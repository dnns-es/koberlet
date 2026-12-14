// El unico sitio donde se crea un proveedor EVM y donde se espera un recibo.
// Existe por dos sustos del 2026-09-09, los dos con la misma forma: la app daba por
// hecho algo del nodo que el nodo no tiene por que cumplir.
const { ethers } = require('ethers');

// 1) LOS GRUPOS DE LLAMADAS
// ethers junta hasta 100 llamadas en un solo envio. Suena a optimizacion y es una trampa:
// hay nodos publicos que limitan el tamano del grupo y, al pasarse, tumban el grupo ENTERO,
// no la llamada sobrante. eth.drpc.org corta en 3 en su plan gratis y dejo los CUATRO saldos
// del puente a cero de golpe, teniendo saldo. Como el nodo lo elige el usuario en Ajustes,
// esto puede volver a pasar con cualquier otro: mejor no depender de que sea generoso.
// 3 es el limite mas bajo que hemos visto de verdad; un nodo mas estricto no da para esta app.
const TOPE_GRUPO = 3;

function proveedor(rpc, extra) {
  const opts = { batchMaxCount: TOPE_GRUPO, ...(extra || {}) };
  const reg = (typeof rpc === 'string') ? _reservas.get(rpc) : null;
  if (reg && reg.lista.length > 1) return new ProveedorRotativo(rpc, reg, opts);
  return new ethers.JsonRpcProvider(rpc, undefined, opts);
}

// 4) EL NODO QUE SE SATURA A MITAD (2.17.1, 07→14-12-2026)
// Los nodos gratis cortan con 429 «demasiadas peticiones» (blastapi sobre Alchemy, tenderly...).
// Antes el nodo se elegia una vez y, si se saturaba a mitad de un envio por el puente, la
// operacion entera moria, y como elegirVivo lo guardaba, seguia muriendo hasta cerrar la app.
// Ahora, ante un limite de peticiones, se pasa al siguiente de la lista y se repite la MISMA
// llamada. Es seguro: un 429 es un "no lo he procesado", y reenviar la misma transaccion firmada
// da el mismo hash. Cualquier otro error se deja pasar tal cual: saltar de nodo ante un revert o
// un fallo de verdad solo esconderia el problema.
// Cada nodo nuevo se comprueba con eth_chainId antes de usarlo, por la misma razon que en
// elegirVivo: no firmar nunca contra una cadena que no es la tuya.
const _reservas = new Map();   // url -> { lista, chainId, clave }
const TOPE_PETICION = 7000;    // ms por peticion y nodo: pasado eso, se prueba el siguiente

function registrarReservas(lista, chainId, clave) {
  const reg = { lista: lista.slice(), chainId: chainId ? Number(chainId) : null, clave, buenos: new Set() };
  for (const u of lista) _reservas.set(u, reg);
}

function esLimite(x) {
  if (!x) return false;
  const code = Number(x.code);
  if (code === 429 || code === -32005) return true;
  const txt = String(x.message || '') + ' ' + String(x.shortMessage || '') + ' ' + JSON.stringify(x.info || x.data || '');
  return /rate limit|too many requests|compute units|exceeded maximum retry|\b429\b/i.test(txt);
}

// Un nodo que tarda demasiado o que no se deja alcanzar es tan inservible como uno saturado:
// los dos se arreglan probando otro. Un error DE LA CADENA (un revert, por ejemplo) no.
function esSaltable(x) {
  if (esLimite(x)) return true;
  const code = String((x && x.code) || '');
  return code === 'TIMEOUT' || code === 'NETWORK_ERROR' || code === 'SERVER_ERROR';
}

class ProveedorRotativo extends ethers.JsonRpcProvider {
  constructor(primero, reg, opts) {
    super(primero, undefined, opts);
    this._reg = reg;
    this._orden = [primero, ...reg.lista.filter(u => u !== primero)];
    this._i = 0;
  }
  async _postear(url, payload) {
    const req = new ethers.FetchRequest(url);
    // Un intento por nodo: reintentar contra el MISMO nodo saturado es esperar por nada, y
    // mientras tanto nadie ve sus saldos. Mejor cambiar de nodo, que es gratis y suele valer.
    req.setThrottleParams({ maxAttempts: 1 });
    // Y un tope por peticion. Sin el, un nodo que acepta la conexion y luego se calla se come
    // los 300 s de fabrica de ethers (14-12-2026: la tarjeta de Ethereum salio «sin conexion»
    // porque un solo nodo mudo agoto el tope de la pantalla antes de que se probara otro).
    req.timeout = TOPE_PETICION;
    req.body = JSON.stringify(payload);
    req.setHeader('content-type', 'application/json');
    const res = await req.send();
    if (res.statusCode === 429 || (res.statusCode === 599 && /429|retry limit/i.test(res.statusMessage))) {
      const e = new Error('el nodo limita las peticiones (' + res.statusCode + ' ' + res.statusMessage + ')'); e.code = 429; throw e;
    }
    res.assertOk();
    let r = res.bodyJson;
    if (!Array.isArray(r)) r = [r];
    const malo = r.find(x => x && x.error && esLimite(x.error));
    if (malo) { const e = new Error('el nodo limita las peticiones: ' + malo.error.message); e.code = 429; throw e; }
    return r;
  }
  async _cadenaOk(url) {
    const reg = this._reg;
    if (!reg.chainId || reg.buenos.has(url)) return true;
    try {
      const [r] = await this._postear(url, { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
      if (r && r.result && Number(r.result) === reg.chainId) { reg.buenos.add(url); return true; }
    } catch (_) { /* no contesta: no vale */ }
    return false;
  }
  async _send(payload) {
    let ultimo = null;
    for (let n = 0; n < this._orden.length; n++) {
      const url = this._orden[this._i];
      // El primero ya lo dio por bueno elegirVivo; los demas se comprueban antes de usarlos.
      if (n === 0 || await this._cadenaOk(url)) {
        try {
          const r = await this._postear(url, payload);
          if (this._reg.clave) _vivos.set(this._reg.clave, url);   // la proxima vez, empezar por este
          return r;
        } catch (e) {
          // Se cambia de nodo si el nodo es el problema (limite, tiempo agotado, red). Un
          // revert u otro error de la cadena se deja pasar: saltar ahi solo lo esconderia.
          if (!esSaltable(e)) throw e;
          ultimo = e;
        }
      }
      this._i = (this._i + 1) % this._orden.length;
    }
    throw ultimo || new Error('sin nodos disponibles');
  }
}

// 2) LA ESPERA DEL RECIBO
// tx.wait() de ethers no se limita a preguntar por el recibo: mientras no lo ve, escanea bloques
// buscando si alguien te ha reemplazado la transaccion, y para eso pide el bloque ENTERO con sus
// transacciones (getBlock(n, true)). Justo esa llamada es la que publicnode dejo de servir, asi
// que la espera reventaba DESPUES de firmar y enviar, con la transaccion ya en la cadena, y el
// usuario veia un error enorme por una transferencia que habia salido bien.
// Aqui se pregunta solo por el recibo. Se pierde la deteccion de reemplazo, que en esta app no
// aporta nada (no reemplazamos transacciones), y se gana no depender de los bloques.
const dormir = (ms) => new Promise(r => setTimeout(r, ms));

async function esperarRecibo(pr, hash, opciones = {}) {
  const { confirmaciones = 1, timeoutMs = 20 * 60 * 1000, intervaloMs = 4000 } = opciones;
  const t0 = Date.now();
  for (;;) {
    let r = null;
    try { r = await pr.getTransactionReceipt(hash); }
    catch (_) { /* hipo del nodo: no es un no, es un "todavia no se sabe". Se reintenta. */ }
    if (r) {
      if (confirmaciones <= 1) return r;
      try { const bn = await pr.getBlockNumber(); if (bn - r.blockNumber + 1 >= confirmaciones) return r; }
      catch (_) { return r; }   // hay recibo; no poder contar confirmaciones no lo invalida
    }
    if (Date.now() - t0 >= timeoutMs) {
      // El mensaje importa: aqui la transaccion YA se firmo y se envio. Decir solo "fallo" empuja
      // a reenviar, que es la forma de pagar dos veces. Hay que decir que puede estar en la cadena.
      const cuanto = timeoutMs >= 60000
        ? Math.round(timeoutMs / 60000) + ' minutos'
        : Math.round(timeoutMs / 1000) + ' segundos';
      const e = new Error('No se pudo confirmar la transaccion en ' + cuanto +
        '. OJO: puede estar YA en la cadena. Comprueba el hash ' + hash +
        ' en un explorador ANTES de volver a enviar.');
      e.hash = hash; e.sinConfirmar = true;
      throw e;
    }
    await dormir(intervaloMs);
  }
}

// 3) EL NODO QUE NO SIRVE
// Un nodo puede estar vivo y aun asi no valer. Lo aprendido el 2026-09-09, en dos sustos y por
// el camino largo, es que preguntarle al nodo "quien eres" no demuestra NADA:
//   - cloudflare-eth.com contesta eth_chainId y luego rechaza eth_getBalance;
//   - rpc.flashbots.net contesta lo mismo y solo acepta envios, no lecturas;
//   - publicnode contesta y sirve saldos, pero dejo de dar bloques por numero.
// Un sondeo que solo mire el chainId habria dado por bueno cualquiera de los tres. Asi que aqui
// se prueba lo que la app USA de verdad: leer un saldo y llamar a un contrato, que es de donde
// salen los tokens y el puente, y ademas en el mismo envio, para que un nodo que corte los
// grupos se caiga aqui y no en mitad de una operacion.
//
// El chainId se comprueba SIEMPRE y no es opcional: saltar a otro nodo a ciegas podria dejarte
// firmando contra una cadena que no es la tuya. Una reserva que sirva otra cadena se descarta
// como si estuviera caida.
const ERC20_BAL = ['function balanceOf(address) view returns (uint256)'];
const SONDA = '0x0000000000000000000000000000000000000000';  // no es de nadie: solo para preguntar
const _vivos = new Map();

function conTope(promesa, url, ms = TOPE_PETICION) {
  let t;
  const reloj = new Promise((_, no) => {
    t = setTimeout(() => { const e = new Error('el nodo ' + url + ' no respondio a tiempo'); e.code = 'TIMEOUT'; no(e); }, ms);
  });
  return Promise.race([promesa, reloj]).finally(() => clearTimeout(t));
}

async function sirve(pr, chainId, token) {
  const red = await pr.getNetwork();
  if (chainId && Number(red.chainId) !== Number(chainId)) {
    const e = new Error('sirve la cadena ' + red.chainId + ', no la ' + chainId);
    e.otraCadena = true;
    throw e;
  }
  // Las dos juntas a proposito: asi van en un solo envio y un nodo que limite el grupo falla aqui.
  const pruebas = [pr.getBalance(SONDA)];
  if (token) pruebas.push(new ethers.Contract(token, ERC20_BAL, pr).balanceOf(SONDA));
  await Promise.all(pruebas);
}

// Devuelve el primer nodo que sirva de verdad, entre el configurado y las reservas del catalogo.
// El del usuario va SIEMPRE primero: si funciona, no se le toca.
async function elegirVivo({ clave, rpc, reservas, chainId, token }) {
  const lista = [...new Set([rpc, ...(reservas || [])].filter(Boolean))];
  if (lista.length > 1) registrarReservas(lista, chainId, clave);
  const guardado = _vivos.get(clave);
  if (guardado && lista.includes(guardado)) return guardado;

  let primerFallo = null;
  for (const u of lista) {
    // El proveedor de la sonda se destruye SIEMPRE: ethers deja reintentando la deteccion
    // de red cada segundo, para siempre, al que no contesta. Sondear sin destruir dejaba un
    // zombi por cada nodo descartado y por cada consulta.
    // Proveedor SIMPLE a proposito: el rotativo saltaria a otro nodo y daria por bueno este.
    const pr = new ethers.JsonRpcProvider(u, undefined, { batchMaxCount: TOPE_GRUPO, staticNetwork: true });
    try {
      // Con tope: un nodo que acepta la conexion y luego se calla tenia 300 s de fabrica, y
      // bloqueaba la sonda entera sin llegar a probar las reservas (14-12-2026).
      await conTope(sirve(pr, chainId, token), u);
      if (clave) _vivos.set(clave, u);
      return u;
    } catch (e) { if (!primerFallo) primerFallo = e; }
    finally { try { pr.destroy(); } catch (_) {} }
  }
  // Se devuelve el motivo del PRIMERO, que es el nodo que el usuario eligio y del que espera
  // noticias. "Fallaron 3 nodos" no le dice a nadie que arreglar.
  throw primerFallo || new Error('sin nodos disponibles');
}

// Olvida el nodo elegido para una red: se vuelve a sondear en la siguiente consulta.
const olvidarVivo = (clave) => _vivos.delete(clave);

module.exports = { proveedor, esperarRecibo, elegirVivo, olvidarVivo, esLimite, esSaltable, registrarReservas, TOPE_GRUPO, TOPE_PETICION };
