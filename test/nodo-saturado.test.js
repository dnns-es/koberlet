// Test del nodo EVM que se satura A MITAD (2.17.1). Sin red: dos nodos de mentira en loopback.
//
// El 07-12-2026 y el 14-12-2026 el puente Ethereum->Kadena fallo con 429 «demasiadas
// peticiones» (blastapi y tenderly). El nodo se elegia una vez y se guardaba, asi que el
// error se repetia hasta cerrar la app. Aqui se comprueba que:
//   1. ante un 429 (HTTP o dentro del JSON-RPC) se salta al siguiente nodo y la llamada sale;
//   2. un nodo de OTRA cadena nunca se usa, aunque este libre;
//   3. un error que no es de limite (un revert, por ejemplo) NO hace saltar de nodo.
//
//   node test/nodo-saturado.test.js
const http = require('http');
const nodo = require('../lib/evmnodo');

let fallos = 0, casos = 0;
function comprueba(nombre, dio, esperado) {
  casos++;
  if (dio !== esperado) { fallos++; console.log('FALLA  ' + nombre + ': esperaba ' + esperado + ' y dio ' + dio); }
  else console.log('ok     ' + nombre);
}

// modo: 'http429' | 'json429' | 'sano' | 'otraCadena' | 'revert'
function nodoFalso(modo) {
  const llamadas = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', d => b += d); req.on('end', () => {
      const p = JSON.parse(b); const lista = Array.isArray(p) ? p : [p];
      lista.forEach(x => llamadas.push(x.method));
      if (modo === 'http429') { res.writeHead(429); return res.end('{"error":"rate limit"}'); }
      const r = lista.map(x => {
        if (modo === 'json429') return { jsonrpc: '2.0', id: x.id, error: { code: -32005, message: 'rate limit exceeded' } };
        if (x.method === 'eth_chainId') return { jsonrpc: '2.0', id: x.id, result: modo === 'otraCadena' ? '0x38' : '0x1' };
        if (modo === 'revert' && x.method === 'eth_call') return { jsonrpc: '2.0', id: x.id, error: { code: 3, message: 'execution reverted', data: '0x' } };
        // Una llamada a contrato devuelve una palabra de 32 bytes, no un numero suelto:
        // con '0x2a' ethers no puede descodificar y el token se da por ilegible. Se
        // contesta por el selector: decimals() -> 18, balanceOf() -> 1 token entero.
        if (x.method === 'eth_call') {
          const dato = String((x.params && x.params[0] && x.params[0].data) || '');
          const palabra = (n) => '0x' + n.toString(16).padStart(64, '0');
          return { jsonrpc: '2.0', id: x.id, result: dato.startsWith('0x313ce567') ? palabra(18n) : palabra(10n ** 18n) };
        }
        return { jsonrpc: '2.0', id: x.id, result: '0x2a' };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(p) ? r : r[0]));
    });
  });
  return new Promise(ok => srv.listen(0, '127.0.0.1', () => ok({ url: 'http://127.0.0.1:' + srv.address().port, llamadas, srv })));
}

(async () => {
  for (const modo of ['http429', 'json429']) {
    const malo = await nodoFalso(modo), otra = await nodoFalso('otraCadena'), bueno = await nodoFalso('sano');
    nodo.registrarReservas([malo.url, otra.url, bueno.url], 1, 'prueba-' + modo);
    const pr = nodo.proveedor(malo.url, { staticNetwork: true });
    let saldo = null;
    try { saldo = await pr.getBalance('0x0000000000000000000000000000000000000000'); } catch (e) { saldo = 'ERR ' + e.message; }
    comprueba(modo + ': salta al nodo sano y lee el saldo', String(saldo), '42');
    comprueba(modo + ': el de otra cadena no se usa para leer', otra.llamadas.includes('eth_getBalance'), false);
    pr.destroy(); [malo, otra, bueno].forEach(x => x.srv.close());
  }

  const rev = await nodoFalso('revert'), sano = await nodoFalso('sano');
  nodo.registrarReservas([rev.url, sano.url], 1, 'prueba-revert');
  const pr = nodo.proveedor(rev.url, { staticNetwork: true });
  let msg = '';
  try { await pr.call({ to: '0x0000000000000000000000000000000000000001', data: '0x' }); } catch (e) { msg = String(e.code); }
  comprueba('revert: no salta de nodo', sano.llamadas.includes('eth_call'), false);
  comprueba('revert: el error llega tal cual', msg, 'CALL_EXCEPTION');
  pr.destroy(); rev.srv.close(); sano.srv.close();

  // Un nodo que acepta la conexion y se calla: antes se comia los 300 s de fabrica de ethers
  // y la tarjeta salia «sin conexion» sin haber probado una sola reserva (14-12-2026).
  const mudo = await new Promise(ok => { const srv = http.createServer(() => {}); srv.listen(0, '127.0.0.1', () => ok({ url: 'http://127.0.0.1:' + srv.address().port, srv })); });
  const vivo = await nodoFalso('sano');
  nodo.registrarReservas([mudo.url, vivo.url], 1, 'prueba-mudo');
  const pm = nodo.proveedor(mudo.url, { staticNetwork: true });
  const t0 = Date.now();
  let saldoMudo = null;
  try { saldoMudo = String(await pm.getBalance('0x0000000000000000000000000000000000000000')); } catch (e) { saldoMudo = 'ERR ' + e.message; }
  const tardo = Date.now() - t0;
  comprueba('nodo mudo: acaba usando el vivo', saldoMudo, '42');
  comprueba('nodo mudo: no tarda mas de 15 s', tardo < 15000, true);
  pm.destroy(); mudo.srv.close(); vivo.srv.close();

  // --- Cuantas peticiones cuesta leer una cartera de Ethereum (19-12-2026) -------
  // El 429 que le saltaba a un usuario era POR SU IP: los nodos gratis cuentan por ahi, y
  // Koberlet se lo gastaba el solo preguntando por cada token DOS cosas -cuanto tengo y
  // cuantos decimales tiene- en cada refresco y por cada cartera. Los decimales no cambian
  // nunca: se preguntan una vez. Y los tokens se piden a la vez, para que vayan en el mismo
  // envio. Si alguien deshace cualquiera de las dos, las peticiones se multiplican otra vez
  // y el usuario lo nota como «el nodo limita las peticiones», no como una lentitud.
  const eth = require('../lib/eth');
  const cuenta = await nodoFalso('sano');
  const dosTokens = [{ symbol: 'USDC', address: '0x' + '1'.repeat(40) }, { symbol: 'USDT', address: '0x' + '2'.repeat(40) }];
  const cuantas = () => cuenta.llamadas.filter(m => m === 'eth_call').length;
  await eth.getBalances('0x' + 'a'.repeat(40), { rpc: cuenta.url, tokens: dosTokens, chainId: 31337 });
  const primera = cuantas();
  await eth.getBalances('0x' + 'b'.repeat(40), { rpc: cuenta.url, tokens: dosTokens, chainId: 31337 });
  const segunda = cuantas() - primera;
  comprueba('la primera lectura pregunta saldo y decimales de cada token', primera, 4);
  comprueba('la segunda ya NO vuelve a preguntar los decimales', segunda, 2);
  cuenta.srv.close();

  comprueba('esSaltable: un tiempo agotado hace cambiar de nodo', nodo.esSaltable({ code: 'TIMEOUT' }), true);
  comprueba('esSaltable: un revert NO hace cambiar de nodo', nodo.esSaltable({ code: 'CALL_EXCEPTION' }), false);

  comprueba('esLimite reconoce el error de tenderly', nodo.esLimite({ code: 'SERVER_ERROR', message: 'exceeded maximum retry limit', info: { responseStatus: '599 CLIENT ESCALATED SERVER ERROR (429 Too Many Requests; exceeded maximum retry limit)' } }), true);
  comprueba('esLimite no confunde un revert', nodo.esLimite({ code: 'CALL_EXCEPTION', message: 'execution reverted' }), false);

  console.log((fallos ? 'FALLAN ' + fallos : 'TODO BIEN') + ' (' + casos + ' casos)');
  process.exit(fallos ? 1 : 0);
})();
