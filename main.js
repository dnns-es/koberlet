// Koberlet - Copyright 2026 DNNS.es (Oberluss)
// SPDX-License-Identifier: Apache-2.0

// Proceso principal. Las privadas viven SOLO aquí (nunca en el renderer). Se firma y se exporta aquí.
const { app, BrowserWindow, ipcMain, shell, dialog, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const vault = require('./lib/vault');
const backup = require('./lib/backup');
const kda = require('./lib/kda');
const eth = require('./lib/eth');
const nodo = require('./lib/evmnodo');
const kdanodo = require('./lib/kdanodo');   // elige el nodo de Kadena midiendo latencia y frescura
const wallets = require('./lib/wallets');
// WalletConnect se carga cuando se usa, no al arrancar: si un dia el paquete viajara sin
// esa dependencia, lo que se queda sin funcionar es WalletConnect y no el monedero entero.
let _wc = null;
const { respuestaFirmada } = require('./lib/wc-comando');
const walletconnect = new Proxy({}, { get: (_t, k) => { if (!_wc) _wc = require('./lib/walletconnect'); return _wc[k]; } });
const bridge = require('./lib/bridge');
const evmswap = require('./lib/evmswap');
const dca = require('./lib/dca');
const ordenes = require('./lib/ordenes');
const precios = require('./lib/precios');   // respaldo del precio: el pool KDA/kb-USDC si CoinGecko falla
const observadas = require('./lib/observadas');
const launch = require('./lib/launch');
const dex = require('./lib/dex');
const swap = require('./lib/swap');
const ethswap = require('./lib/ethswap');
const tron = require('./lib/tron');
const tron2kda = require('./lib/tron2kda');
const { ethers } = require('ethers');
const ktime = require('./lib/kdatime');
const QRCode = require('qrcode');
// Indexador propio. La clave identifica el CANAL «Koberlet-escritorio» ante kdaindex
// (id 9, creada el 06-10-2026). No es un secreto: va dentro del .exe que se reparte y
// solo da el nivel gratis; está puesta para que el historial siga cuando kdaindex
// cierre el acceso anónimo. Revocable desde el panel del indexador.
const KDAINDEX = 'https://kdaindex.dnns.es';
const KDAINDEX_CAB = { 'X-API-Key': 'kdx_DzAh-SPt1hNiznSCzcQjClnScGRTsA2J' };
// Ledger: carga PEREZOSA (node-hid es un módulo nativo; si fallara en algún equipo, la app debe arrancar igual).
let _ledger = null;
function ledger() { if (!_ledger) _ledger = require('./lib/ledger'); return _ledger; }

// Modo PORTABLE: la bóveda va JUNTO al ejecutable (M.2/USB), no en AppData.
const _exeDir = path.dirname(app.getPath('exe'));
const _portDir = process.env.PORTABLE_EXECUTABLE_DIR
  || (fs.existsSync(path.join(_exeDir, 'portable.flag')) ? _exeDir : null);
if (_portDir) app.setPath('userData', path.join(_portDir, 'MonederoDNNS-datos'));

const VAULT = () => path.join(app.getPath('userData'), 'vault.json');
const CONFIG = () => path.join(app.getPath('userData'), 'config.json');
const HISTORY = () => path.join(app.getPath('userData'), 'history.json');

// Historial local de operaciones (el indexador del fork está caído; lo llevamos nosotros). No es secreto → fichero plano.
const loadHistory = () => { try { return JSON.parse(fs.readFileSync(HISTORY(), 'utf8')); } catch (_) { return []; } };
function logHistory(e) { try { const h = loadHistory(); h.unshift({ ts: Date.now(), ...e }); fs.writeFileSync(HISTORY(), JSON.stringify(h.slice(0, 300), null, 2)); } catch (_) {} }
// Cambia campos de una entrada ya escrita (se busca por su id: requestKey o hash). Sirve para
// que un puente pase de "en camino" a "entregado" sin duplicar la fila.
function updateHistory(id, patch) {
  try {
    const h = loadHistory(); const i = h.findIndex(x => x.id === id); if (i < 0) return false;
    h[i] = { ...h[i], ...patch }; fs.writeFileSync(HISTORY(), JSON.stringify(h, null, 2)); return true;
  } catch (_) { return false; }
}

const DEFAULT_CONFIG = {
  // Red Kadena. Hubo dos hasta la 2.11.0: esta y la de Kadena Inc (api.chainweb.com).
  // La de Inc se quitó el 22-09-2026 porque su dominio YA NO EXISTE: `nslookup
  // api.chainweb.com` responde "Non-existent domain" desde cualquier sitio. Estaba
  // apagada de fábrica desde 07/2026, así que lo único que podía hacer era dar
  // errores a quien la encendiera por curiosidad.
  // `node` NO se elige aquí: lo pone lib/kdanodo.js midiendo (ver loadConfig).
  kda: {
    networks: [
      // `nft`: dónde vive el ledger de NFT de esa red, quién sabe qué tiene una
      // cuenta (descubridor, opcional) y por dónde se leen los ipfs://. Igual que
      // `tokens`, va en el código y no en la config del usuario (modelo Alex #4).
      // `tokens`: fungibles KDA a mostrar además del kb-* del puente. Lista FIJA del código (no de la
      // config del usuario) — modelo Alex #4: el renderer no puede inyectar contratos de token.
      // Cada uno: {module (namespace.contrato fungible-v2), symbol, precision, chain, cg (id CoinGecko o null si sin precio)}.
      { key: 'fork', name: 'Kadena', node: kdanodo.DE_FABRICA[0], networkId: 'mainnet01', color: '#63e038', enabled: true, fork: true,
        nft: { ledger: 'marmalade-v2.ledger', chain: '0', descubridor: null, pasarela: 'https://ipfs.io/ipfs/' },
        tokens: [
          { module: 'n_57fcd6f7b72e8949af51a8d6f17fe12cc7719d10.pco', symbol: 'PCO', precision: 12, chain: 0, cg: null },
          // SPT (Smart Pacts, de Alex): fungible-v2 + fungible-xchain-v1, sin mint, 100.000 emitidos
          // de una vez. La venta directa (SPT-launch) vive en la chain 0, así que el saldo se mira ahí.
          { module: 'n_48867b242317a0216a67f8c7ca26696b5878e0e3.SPT', symbol: 'SPT', precision: 12, chain: 0, cg: null }
          // Ademas de estos, la tarjeta enseña cualquier token del Mercado (pools de la
          // chain 2) en el que la cuenta tenga saldo: ver `saldosMercado` en el balance.
        ] },
      // Devnet de DNNS (vuelve en la 2.16.14; estuvo hasta la 2.10.0). Red de PRUEBAS: su KDA
      // no vale nada, así que `pruebas: true` hace que cuente 0 en el total del dashboard.
      // Apagada de fábrica: se enciende en Redes como cualquier otra, y convive con la real
      // (ya no hay "modo pruebas" excluyente ni grifo). El nodo es fijo: la sonda de kdanodo
      // solo elige el de la red `fork`.
      { key: 'devnet', name: 'Devnet', node: 'https://devnet.dnns.es', networkId: 'development', color: '#f59e0b', enabled: false, fork: false, pruebas: true,
        tokens: [
          { module: 'free.gia', symbol: 'GIA', precision: 2, chain: 2, cg: null },
          { module: 'free.gym-token', symbol: 'GYM', precision: 12, chain: 0, cg: null }
        ] },
      // El descubridor es el CATÁLOGO PÚBLICO de piezas de la tienda (sin `?cuenta=`):
      // de él salen los candidatos y el dueño lo confirma la cadena, wallet aparte.
      // El panel privado `/api/mis-piezas` ya no sirve: desde 08/2026 exige sesión
      // firmada en el navegador (se cerró un IDOR) y contestaba 401 a la wallet.
    ],
    chains: Array.from({ length: 20 }, (_, i) => i)
  },
  // Redes EVM (la MISMA dirección 0x vale en todas). cg = id CoinGecko del nativo. enabled = mostrar por defecto.
  evm: [
    // OJO con el nodo de Ethereum: publicnode dejo de servir bloques PEDIDOS POR NUMERO
    // (eth_getBlockByNumber con un numero, aunque sea el ultimo bloque) y contesta
    // "Archive requests require a personal token" con HTTP 403. Ethers usa justo esa
    // llamada dentro de tx.wait() para mirar si te reemplazaron la transaccion, asi que
    // TODO envio en Ethereum (puente, cambio USDT/USDC, transferencia) reventaba al
    // esperar la confirmacion, con la transaccion ya firmada y en la cadena. Solo pasa en
    // Ethereum: los nodos de Arbitrum/Base/BNB/Polygon de publicnode siguen sirviendolos.
    // Y OJO al elegir recambio: ethers AGRUPA varias llamadas en un solo envio (hasta 100), y hay nodos
    // que limitan el tamano del grupo. eth.drpc.org, sin ir mas lejos, rechaza grupos de mas de 3 en su
    // plan gratis; como el puente pide los 4 saldos de golpe, fallaba el grupo entero y los cuatro
    // tokens salian a CERO, que en una cartera es de lo peor que puede pasar. Recambio valido = sirve
    // bloques por numero Y aguanta grupos de 20. Comprobado asi antes de poner este.
    // 19-12-2026: el 429 que le saltaba a un usuario es POR SU IP, no del nodo (desde aqui los
    // mismos nodos contestaban 200). Con tres reservas, un rato de limite las agotaba. Se probaron
    // uno a uno -bloque por numero, bloque VIEJO con transacciones dentro, y grupo de 3 mezclando
    // saldo y balanceOf- y pasan los seis de la lista. Fuera quedaron: 1rpc.io y eth.merkle.io
    // (429 a la primera), llamarpc (525), ankr (pide clave), flashbots (el eth_call en grupo falla)
    // y eth-pokt (no sirve bloques). publicnode VUELVE: lo que lo echo en 2.14 era que no servia
    // bloques por numero, y hoy los sirve, viejos y con transacciones incluidas.
    { key: 'eth', name: 'Ethereum', enabled: true, rpc: 'https://eth-mainnet.public.blastapi.io', chainId: 1,
      reservas: ['https://ethereum-rpc.publicnode.com', 'https://cloudflare-eth.com', 'https://eth.rpc.blxrbdn.com',
                 'https://eth.drpc.org', 'https://rpc.mevblocker.io', 'https://gateway.tenderly.co/public/mainnet'], symbol: 'ETH', cg: 'ethereum', color: '#627eea',
      tokens: [{ symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', cg: 'usd-coin' }, { symbol: 'USDT', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', cg: 'tether' },
               // kb-KDA: el KDA que cruza el puente Kinesis hacia Ethereum (12 decimales; se leen del contrato). Sin esto
               // la wallet de Ethereum no lo enseñaba ni dejaba enviarlo, aunque el puente si lo trajera (2.16.9).
               { symbol: 'kb-KDA', address: '0x7786F1eb2eC198A04d8f5e3Fc36fAB14da370076', cg: 'kadena' }] },
    { key: 'arb', name: 'Arbitrum', enabled: false, rpc: 'https://arbitrum-one-rpc.publicnode.com', chainId: 42161,
      reservas: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum.drpc.org'], symbol: 'ETH', cg: 'ethereum', color: '#28a0f0',
      tokens: [{ symbol: 'USDC', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', cg: 'usd-coin' }, { symbol: 'USDT', address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', cg: 'tether' }] },
    { key: 'base', name: 'Base', enabled: false, rpc: 'https://base-rpc.publicnode.com', chainId: 8453,
      reservas: ['https://mainnet.base.org', 'https://base.drpc.org'], symbol: 'ETH', cg: 'ethereum', color: '#0052ff',
      tokens: [{ symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', cg: 'usd-coin' }] },
    { key: 'bnb', name: 'BNB Chain', enabled: false, rpc: 'https://bsc-rpc.publicnode.com', chainId: 56,
      reservas: ['https://bsc-dataseed.bnbchain.org', 'https://bsc.drpc.org'], symbol: 'BNB', cg: 'binancecoin', color: '#f0b90b',
      tokens: [{ symbol: 'USDT', address: '0x55d398326f99059fF775485246999027B3197955', cg: 'tether' }, { symbol: 'USDC', address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', cg: 'usd-coin' }] },
    { key: 'pol', name: 'Polygon', enabled: false, rpc: 'https://polygon-bor-rpc.publicnode.com', chainId: 137,
      reservas: ['https://polygon.drpc.org'], symbol: 'POL', cg: 'polygon-ecosystem-token', color: '#8247e5',
      tokens: [{ symbol: 'USDC', address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', cg: 'usd-coin' }, { symbol: 'USDT', address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', cg: 'tether' }] }
  ],
  // DCA de KoberluSW: contrato en el fork que custodia el bote y compra periodicamente.
  // Koberlet solo crea, recarga, pausa y cierra planes: las compras las dispara el
  // vigilante de KoberluSW, que paga su propio gas. Modulo y tokens fijos del codigo.
  dca: {
    red: 'fork',
    modulo: 'free.ksw-dca2',
    // Los tokens `nuevo` (kb-ETH, FLUX, bro) solo existen en ksw-dca3, y siempre contra
    // KDA. KDA <-> kb-USDC sigue en dca2, que es el que ya esta probado con dinero.
    moduloNuevo: 'free.ksw-dca3',
    moduloOrdenes: 'free.ksw2',   // ordenes limite, para el resumen del Panel
    gasolinera: 'free.ksw-gasolinera',   // paga el gas del DCA (solo dca2: dca3 no lo admite)
    tokens: {
      KDA: { modulo: 'coin', precision: 12, minCuota: 100 },
      'kb-USDC': { modulo: 'n_e595727b657fbbb3b8e362a05a7bb8d12865c1ff.kb-USDC', precision: 6, minCuota: 1 },
      'kb-ETH': { modulo: 'n_e595727b657fbbb3b8e362a05a7bb8d12865c1ff.kb-ETH', precision: 18, minCuota: 0.0004, nuevo: true },
      FLUX: { modulo: 'runonflux.flux', precision: 8, minCuota: 15, nuevo: true },
      bro: { modulo: 'n_582fed11af00dc626812cd7890bb88e72067f28c.bro', precision: 12, minCuota: 0.0002, nuevo: true }
    },
    comision: 0.005,        // 0,5% del contrato por compra, ademas del 0,3% del pool
    web: 'https://koberlusw.dnns.es'   // para consultarlo desde el movil
  },
  // VENTAS DIRECTAS (Launch). Un token a precio fijo contra su contrato: sin pool,
  // sin deslizamiento y sin comision. Anadir otra venta es una entrada mas aqui, no
  // codigo. El renderer elige por `clave` y nunca manda direcciones de contrato.
  launch: {
    red: 'fork',
    ventas: [
      {
        clave: 'spt',
        nombre: 'SPT · Smart Pacts',
        simbolo: 'SPT',
        modulo: 'n_48867b242317a0216a67f8c7ca26696b5878e0e3.SPT-launch',
        token: 'n_48867b242317a0216a67f8c7ca26696b5878e0e3.SPT',
        precision: 12,
        chain: '0',                    // OJO: la venta vive en la 0, Koberlet opera en la 2
        de: 'Alex, de la comunidad de Pact',
        web: 'https://koberlusw.dnns.es',
        // Riesgos que la ficha DEBE ensenar. No son adorno: el contrato no esta
        // congelado y su keyset de gobierno puede cambiarlo despues de que compres.
        avisos: ['no_congelado', 'precio_variable', 'otra_chain']
      }
    ]
  },
  // Cambios permitidos en Ethereum (Uniswap V3). Sirve sobre todo para pasar USDT a USDC
  // ANTES de cruzar el puente: en Kadena el unico token con mercado es kb-USDC, asi que un
  // USDT que llegue como kb-USDT no se puede cambiar a KDA (no existe ese pool en kaddex).
  // La lista es fija del codigo; el renderer solo elige par por simbolo, nunca da direcciones.
  evmSwap: {
    red: 'eth',
    pares: [
      { de: 'USDT', a: 'USDC', tokenDe: '0xdAC17F958D2ee523a2206206994597C13D831ec7', tokenA: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decDe: 6, decA: 6 },
      { de: 'USDC', a: 'USDT', tokenDe: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', tokenA: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decDe: 6, decA: 6 }
    ]
  },
  // Puente Kinesis (fork). Solo simulación por ahora. Dos orillas: Kadena (dominio 626) y Ethereum (1).
  bridge: {
    // `node`: lo pone kdanodo en loadConfig, igual que el de la red. Antes estaba
    // escrito aquí y era el tercero de los tres sitios con el nodo a fuego.
    kda: { node: kdanodo.DE_FABRICA[0], networkId: 'mainnet01', chain: 2, domain: 626 },
    // mailbox: el buzon Hyperlane del fork en Ethereum (NO el de Hyperlane oficial). Se le pregunta
    // `delivered(messageId)` para saber si el rele ya entrego un envio Kadena→Ethereum.
    evm: { rpc: 'https://eth-mainnet.public.blastapi.io', name: 'Ethereum', domain: 1, mailbox: '0x82A729A4c7B2aeBDdbFCCF533e7B75c61c45c23c' },   // mismo nodo que la red `evm`; loadConfig lo reemplaza por el que tengas en Ajustes
    // OJO con las mayusculas de estas direcciones: en Ethereum el patron de mayusculas ES la
    // suma de verificacion (EIP-55) y ethers RECHAZA la direccion antes de llamar. Los routers
    // de USDT, DAI y WBTC lo tenian mal y el puente fallaba con "bad address checksum" en la
    // primera llamada: solo funcionaba USDC. Hay un test que lo comprueba (npm test).
    routes: [
      { symbol: 'USDC', cg: 'usd-coin', kadenaModule: 'kb-USDC', evmRouter: '0x81C2813aa88F66bca1e55838045Aaceb72FEbFc1', evmToken: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
      { symbol: 'USDT', cg: 'tether', kadenaModule: 'kb-USDT', evmRouter: '0x9CFDB123cE10CFBe276393D4B666AEBBE766ad8F', evmToken: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
      { symbol: 'DAI', cg: 'dai', kadenaModule: 'kb-DAI', evmRouter: '0x85CC60531119041B250003E25fe0c5920606c6dB', evmToken: '0x6B175474E89094C44Da98b954EedeAC495271d0F', decimals: 18 },
      { symbol: 'WBTC', cg: 'wrapped-bitcoin', kadenaModule: 'kb-WBTC', evmRouter: '0xDFdB8F3dEb5458BFA25cc97df41298A915a34BF3', evmToken: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', decimals: 8 }
    ],
    // RUTAS DE COLATERAL (13-11-2026): el viaje al reves. KDA nativo se GUARDA en Kadena (cuenta
    // `colateral` del modulo `KDA` del puente) y en Ethereum se acuña kb-KDA, que es a la vez el
    // token y su propio router. Van en lista APARTE de `routes` a proposito: `routes` se usa en
    // medio programa para pintar saldos "kb-<simbolo>" en Kadena y mover esos tokens, y meter KDA
    // ahi lo enseñaria dos veces (como KDA y como un "kb-KDA" que en Kadena no existe).
    // Los dos sentidos. La vuelta (Ethereum → Kadena) QUEMA kb-KDA y libera los KDA del colateral;
    // no necesita approve, porque el token es su propio router (ver `sinPermiso` en lib/bridge.js).
    // `evmSymbol`: como se llama el token en la orilla de Ethereum (alli no es KDA, es kb-KDA).
    // Verificado en cadena: (KDA.has-remote-router 1) = este evmToken; (KDA.get-collateral-account)
    // = esta cuenta; (KDA.get-collateral-asset) = coin; kb-KDA.decimals() = 12.
    nativas: [
      { symbol: 'KDA', evmSymbol: 'kb-KDA', cg: 'kadena', kadenaModule: 'KDA', colateral: 'c:TLKMz0rO15FnZARzjvdoT6FHMGWqc8NGI0V_p2KvjY4', evmRouter: '0x7786F1eb2eC198A04d8f5e3Fc36fAB14da370076', evmToken: '0x7786F1eb2eC198A04d8f5e3Fc36fAB14da370076', decimals: 12 }
    ]
  },
  // Tron (11-11-2026). Mucha gente tiene su USDT ahí (Trust Wallet). Tokens fijos del código,
  // como en EVM: el renderer elige por dirección de esta lista y nunca puede meter otra.
  // Del usuario solo se respeta un nodo https y su clave de API de TronGrid (opcional: sin ella
  // el nodo público deja 3 peticiones por segundo, y Koberlet las espacia para no pasarse).
  tron: {
    name: 'Tron', color: '#EB0029', symbol: 'TRX', cg: 'tron',
    node: 'https://api.trongrid.io', apiKey: '',
    tokens: [
      { symbol: 'USDT', address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6, cg: 'tether' }
    ]
  }
};

// unlocked = { key, salt, params, data:{ wallets:[...], active, shown } }  SOLO en memoria del main.
// L-2: se retiene la CLAVE derivada, no la passphrase en claro.
let unlocked = null;

// Re-autenticación: re-deriva la clave con la passphrase entrada y la compara en tiempo constante
// con la clave de sesión (Alex #6 + auditoría interna L-2: no se guarda la passphrase en claro).
function passOk(input) {
  if (!unlocked) return false;
  try {
    const k = crypto.scryptSync(String(input), unlocked.salt, 32, { N: unlocked.params.N, r: unlocked.params.r, p: unlocked.params.p, maxmem: 256 * 1024 * 1024 });
    return crypto.timingSafeEqual(k, unlocked.key);
  } catch (_) { return false; }
}

// M-2: auto-bloqueo por inactividad. Al saltar, borra la sesión y avisa al renderer para volver al desbloqueo.
let lockTimer = null;
function armAutoLock() {
  if (lockTimer) { clearTimeout(lockTimer); lockTimer = null; }
  if (!unlocked) return;
  const mins = loadConfig().lockMinutes;
  if (!mins || mins <= 0) return; // 0 = nunca
  lockTimer = setTimeout(() => {
    unlocked = null; lockTimer = null;
    for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send('locked'); } catch (_) {} }
  }, mins * 60 * 1000);
}
function touchActivity() { if (unlocked) armAutoLock(); }

// El nodo EVM que sirve de verdad: el del usuario si funciona y, si no, la primera reserva del
// catalogo que pase el sondeo. Ver elegirVivo en lib/evmnodo.js, que es donde esta el porque:
// un nodo puede estar vivo, contestar quien es y aun asi no servir para nada.
const rpcDe = (n, clave) => nodo.elegirVivo({
  clave: clave || n.key, rpc: n.rpc, reservas: n.reservas, chainId: n.chainId,
  token: (n.tokens && n.tokens[0] && n.tokens[0].address) || null
});

// El puente va por Ethereum: mismas reservas y misma comprobacion que la red 'eth', y misma
// clave de cache para no sondear dos veces lo mismo.
// Lee la config el mismo si no se la pasan. REGRESION 2.8.3 (09→13-09-2026): cuatro manejadores
// del puente lo llamaban con una `c` que no existia en su ambito → ReferenceError → el sentido
// Ethereum→Kadena entero (saldos, simular, enviar) muerto, y la lista de tokens clavada en
// "cargando saldos…". Con el argumento opcional ya no hay forma de volver a tropezar ahi.
const rpcEvmPuente = async (c) => {
  c = c || loadConfig();
  const eth1 = c.evm.find(n => n.key === 'eth');
  return eth1 ? rpcDe(eth1) : c.bridge.evm.rpc;
};

const loadConfig = () => {
  let c;
  try { c = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG(), 'utf8')) }; } catch (_) { c = { ...DEFAULT_CONFIG }; }
  // Normaliza las redes Kadena, preservando qué tenía activado el usuario. Desde la
  // 2.11.0 solo hay una red, así que una config vieja con la de Inc dentro se queda
  // sin ella sola: la lista se reconstruye siempre desde DEFAULT_CONFIG.
  const savedNets = (c.kda && Array.isArray(c.kda.networks)) ? c.kda.networks : null;
  c.kda = {
    chains: (c.kda && c.kda.chains) || DEFAULT_CONFIG.kda.chains,
    // Nodos añadidos por el usuario y el que haya fijado a mano. Es lo ÚNICO de los
    // nodos que se guarda: los de fábrica salen del código (modelo Alex #4).
    nodos: (c.kda && Array.isArray(c.kda.nodos)) ? c.kda.nodos.filter(kdanodo.urlValida) : [],
    nodoFijo: (c.kda && typeof c.kda.nodoFijo === 'string') ? c.kda.nodoFijo : null,
    networks: DEFAULT_CONFIG.kda.networks.map(n => { const s = savedNets ? savedNets.find(x => x.key === n.key) : null; return { ...n, enabled: s ? !!s.enabled : n.enabled }; })
  };
  // El nodo no se guarda ni se elige a mano (salvo que el usuario lo fije): lo pone
  // la sonda de kdanodo, que mide latencia Y frescura. Se escribe aquí, en el único
  // sitio por el que pasa toda la configuración, para que los 54 puntos que leen
  // `red.node` sigan viendo un texto y no se enteren de nada.
  const _elegido = kdanodo.mejor();
  for (const n of c.kda.networks) if (n.fork) n.node = _elegido;
  c.launch = DEFAULT_CONFIG.launch;     // el catalogo de ventas es fijo del codigo
  c.dca = DEFAULT_CONFIG.dca;           // modulo y tokens del DCA: fijos del codigo
  c.evmSwap = DEFAULT_CONFIG.evmSwap;   // el catalogo de cambios es fijo del codigo, como el puente
  // Auditoría Alex #4: las redes EVM se reconstruyen desde DEFAULT (routers, tokens, símbolos fijos del código);
  // del usuario solo se conserva `enabled` y un `rpc` que sea https válido. Así el renderer no puede repuntar
  // los endpoints de firma a un nodo hostil ni inyectar contratos de token arbitrarios.
  const savedEvm = Array.isArray(c.evm) ? c.evm : null;
  const httpsOk = (u) => { try { return new URL(u).protocol === 'https:'; } catch (_) { return false; } };
  // El nodo se guarda en config.json, asi que cambiar el de fabrica NO arregla a quien ya haya abierto
  // Koberlet alguna vez: tiene el de antes pegado ahi y seguiria yendo al nodo que ya no sirve bloques
  // por numero. Hay que soltarlo a mano, una sola vez. Del minimo alcance posible: solo la red 'eth' y
  // solo si lo guardado es EXACTAMENTE ese endpoint, para no pisarle a nadie un nodo elegido a conciencia.
  // Los de Arbitrum/Base/BNB/Polygon de publicnode siguen bien y no se tocan.
  //  - (vacia) 19-12-2026: ethereum-rpc.publicnode.com estuvo aqui desde la 2.14 porque dejo de
  //    dar bloques por numero y rompia la espera de la tx. Vuelto a medir hoy: sirve el ultimo
  //    bloque, uno viejo, y uno viejo CON las transacciones dentro, que es justo lo que pide
  //    tx.wait(). Arreglado, asi que sale de aqui y entra como reserva.
  // OJO al anadir: esta lista es para nodos INSERVIBLES, y quitarle a alguien el nodo que ha
  // elegido es intrusivo. eth.drpc.org estuvo aqui unas horas porque rechazaba los grupos de mas
  // de 3 llamadas y pintaba cuatro saldos a cero; desde que lib/evmnodo.js limita el tamano del
  // grupo funciona perfectamente (medido: 6 de 6 lecturas correctas), asi que ya no pinta nada
  // aqui. Si un nodo se arregla, sale de la lista; si no, no es un nodo inservible, es una mania.
  const NODOS_ETH_INSERVIBLES = [];
  c.evm = DEFAULT_CONFIG.evm.map(n => {
    const s = savedEvm ? savedEvm.find(x => x.key === n.key) : null;
    const suyo = (s && httpsOk(s.rpc) && !(n.key === 'eth' && NODOS_ETH_INSERVIBLES.includes(s.rpc))) ? s.rpc : null;
    return { ...n, enabled: s ? !!s.enabled : n.enabled, rpc: suyo || n.rpc };
  });
  // El puente (rutas/tokens/cg) es fijo del fork: una config guardada vieja podia quedarse sin `cg` -> precios kb-* a 0.
  // Lo unico que NO se fija aqui es el nodo: el puente usa el mismo que la red Ethereum, para que cambiarlo en Ajustes
  // sirva tambien para el puente. Antes no: `bridge.evm.rpc` estaba clavado en el codigo, asi que cuando el nodo de
  // fabrica se caia (o dejaba de servir bloques por numero) el usuario no tenia forma de arreglarlo sin recompilar.
  // El valor sale del MISMO campo ya saneado de `c.evm` (https validado, auditoria Alex #4): no abre via nueva para
  // repuntar la firma a un nodo hostil, es exactamente el nodo que el usuario ya eligio para Ethereum.
  const redEth = c.evm.find(n => n.key === 'eth');
  c.bridge = { ...DEFAULT_CONFIG.bridge,
    // La orilla Kadena del puente usa el MISMO nodo que la red, elegido por la sonda.
    kda: { ...DEFAULT_CONFIG.bridge.kda, node: _elegido },
    evm: { ...DEFAULT_CONFIG.bridge.evm, rpc: (redEth && redEth.rpc) || DEFAULT_CONFIG.bridge.evm.rpc } };
  // Tron: igual que EVM, todo fijo del código salvo un nodo https y la clave de API.
  const tronSuyo = (c.tron && typeof c.tron === 'object') ? c.tron : {};
  c.tron = { ...DEFAULT_CONFIG.tron,
    node: httpsOk(tronSuyo.node) ? tronSuyo.node : DEFAULT_CONFIG.tron.node,
    apiKey: /^[0-9a-f-]{20,64}$/i.test(String(tronSuyo.apiKey || '')) ? String(tronSuyo.apiKey) : '' };
  c.updateMode = (c.updateMode === 'auto') ? 'auto' : 'manual'; // manual por defecto: avisar y que el usuario decida
  c.lockMinutes = (c.lockMinutes === undefined || c.lockMinutes === null) ? 10 : Math.max(0, Number(c.lockMinutes) || 0); // M-2: auto-bloqueo, 10 min por defecto (0=nunca)
  // Libreta de direcciones (idea 1): lista {alias, address, kind:'kda'|'evm'} saneada. No es secreto.
  c.addressBook = (Array.isArray(c.addressBook) ? c.addressBook : [])
    .filter(e => e && typeof e.address === 'string' && typeof e.alias === 'string')
    .map(e => ({ alias: String(e.alias).slice(0, 60), address: String(e.address).slice(0, 128), kind: e.kind === 'evm' ? 'evm' : 'kda' }))
    .slice(0, 200);
  // Metadatos por wallet (idea 15): {tag:'fria'|'caliente'|'', note}. No es secreto.
  const wmIn = (c.walletMeta && typeof c.walletMeta === 'object' && !Array.isArray(c.walletMeta)) ? c.walletMeta : {};
  const wm = {}; for (const k in wmIn) { const e = wmIn[k] || {}; wm[k] = { tag: ['fria', 'caliente'].includes(e.tag) ? e.tag : '', note: String(e.note || '').slice(0, 200) }; }
  c.walletMeta = wm;
  delete c.importPath; // línea muerta de la versión que importaba TeamRed.json desde F: — la bóveda es autocontenida
  return c;
};
const saveConfig = (c) => fs.writeFileSync(CONFIG(), JSON.stringify(c, null, 2));
const saveVault = () => vault.guardar(VAULT(), unlocked.key, unlocked.salt, unlocked.params, unlocked.data);
function backupVault() {
  const p = VAULT(); if (!fs.existsSync(p)) return;
  const d = new Date(); const ts = d.toISOString().replace(/[:T]/g, '-').slice(0, 19);
  fs.copyFileSync(p, path.join(app.getPath('userData'), 'vault-' + ts + '.bak.json'));
}

// Normaliza el formato antiguo a "una wallet = una red". Un perfil con KDA+EVM se DIVIDE en dos wallets.
function migrate(data) {
  let changed = false, wallets = [], active = null;
  const push = (w) => wallets.push(w);
  if (data && data.wallets) {
    for (const w of data.wallets) {
      if (w.kind) { push(w); continue; }             // ya normalizado
      changed = true;
      const hasK = !!w.kda, hasE = !!w.eth;
      if (hasK && hasE) {
        const idK = crypto.randomUUID(), idE = crypto.randomUUID();
        push({ id: idK, label: w.label + ' KDA', kind: 'kda', kda: w.kda, eth: null });
        push({ id: idE, label: w.label + ' EVM', kind: 'evm', net: 'eth', kda: null, eth: w.eth });
        if (data.active === w.id) active = idK;
      } else if (hasK) {
        push({ id: w.id, label: w.label, kind: 'kda', kda: w.kda, eth: null });
        if (data.active === w.id) active = w.id;
      } else {
        push({ id: w.id, label: w.label, kind: 'evm', net: 'eth', kda: null, eth: w.eth });
        if (data.active === w.id) active = w.id;
      }
    }
  } else if (data && (data.kda || data.eth)) {         // formato antiquísimo {kda,eth}
    changed = true;
    if (data.kda) push({ id: crypto.randomUUID(), label: 'Wallet KDA', kind: 'kda', kda: data.kda, eth: null });
    if (data.eth) push({ id: crypto.randomUUID(), label: 'Wallet EVM', kind: 'evm', net: 'eth', kda: null, eth: data.eth });
  }
  if (!wallets.length) throw new Error('Bóveda vacía o corrupta.');
  if (!active || !wallets.some(w => w.id === active)) active = (data && data.active && wallets.some(w => w.id === data.active)) ? data.active : wallets[0].id;
  // shown = conjunto de wallets visibles en el dashboard (varias a la vez). Por defecto: todas.
  const prevShown = Array.isArray(data && data.shown) ? data.shown.filter(id => wallets.some(w => w.id === id)) : null;
  const shown = (prevShown && prevShown.length) ? prevShown : wallets.map(w => w.id);
  return { data: { wallets, active, shown }, changed };
}
const active = () => unlocked.data.wallets.find(w => w.id === unlocked.data.active) || unlocked.data.wallets[0];
const shownIds = () => (unlocked.data.shown && unlocked.data.shown.length) ? unlocked.data.shown : unlocked.data.wallets.map(w => w.id);
const shownWallets = () => shownIds().map(id => unlocked.data.wallets.find(w => w.id === id)).filter(Boolean);
const evmNetName = (key) => { const n = loadConfig().evm.find(x => x.key === key); return n ? n.name : 'EVM'; };
function enableEvmNet(key) { if (!key) return; const c = loadConfig(); const n = c.evm.find(x => x.key === key); if (n && !n.enabled) { n.enabled = true; saveConfig(c); } }

// Precios (CoinGecko, caché 60s): las cuatro monedas + variación 24h.
// `full` = { cgId:{usd,eur,gbp,chf,chg} }.
//
// Las cuatro van en la MISMA peticion: CoinGecko las devuelve juntas y no cuesta
// ni una llamada mas. Por eso anadir una moneda es una palabra aqui y una linea
// en MONEDAS del renderer, y no una fuente de cambio nueva.
const FIATS = precios.FIATS;
let _priceCache = { at: 0, full: {} };
// Las razones eur/usd, gbp/usd y chf/usd de la ultima respuesta buena de CoinGecko,
// para el respaldo (ver lib/precios.js). No es secreto: fichero plano.
const RAZONES = () => path.join(app.getPath('userData'), 'cambios.json');
const cargarRazones = () => { try { return precios.razonesVigentes(JSON.parse(fs.readFileSync(RAZONES(), 'utf8'))); } catch (_) { return null; } };
const guardarRazones = (r) => { try { if (r) fs.writeFileSync(RAZONES(), JSON.stringify(r)); } catch (_) {} };
async function refreshPrices() {
  if (Date.now() - _priceCache.at < 60000 && Object.keys(_priceCache.full).length) return;
  const ids = 'kadena,ethereum,binancecoin,polygon-ecosystem-token,usd-coin,tether,dai,wrapped-bitcoin,tron';
  let m = {};
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=' + ids + '&vs_currencies=' + FIATS.join(',') + '&include_24hr_change=true', { signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    for (const k of Object.keys(j)) {
      const e = { chg: j[k].usd_24h_change, fuente: 'coingecko' };
      for (const f of FIATS) e[f] = j[k][f];
      m[k] = e;
    }
    if (m.kadena) guardarRazones(precios.razonesDe(m.kadena));
  } catch (_) { m = {}; /* sin red o bloqueado: abajo el respaldo */ }
  // RESPALDO (29/09/2026): sin KDA de CoinGecko -403 de CloudFront, cuota, o un
  // 200 sin el- el KDA sale del pool KDA/kb-USDC del Mercado, y las estables a un
  // dolar. Lo demas se queda como estuviera en la ultima lectura buena.
  if (!m.kadena || !(Number(m.kadena.usd) > 0)) {
    try {
      const { cfg, c } = cfgDca();
      const res = await tope(ordenes.reservas(cfg, parOrdenes(c)), 'el pool', 10000);
      m = { ..._priceCache.full, ...m, ...precios.respaldo(res.precio, cargarRazones()) };
    } catch (_) { /* ni pool: se mantiene la ultima */ }
  }
  if (Object.keys(m).length) _priceCache = { at: Date.now(), full: m };
}
// Compat: el cálculo de saldos usa un mapa { cgId: usd } (números).
async function getPrices() { await refreshPrices(); const m = {}; for (const k in _priceCache.full) m[k] = _priceCache.full[k].usd; return m; }
async function getPricesFull() { await refreshPrices(); return _priceCache.full; }

function view() {
  if (!unlocked) return null;
  const shown = new Set(shownIds());
  return {
    wallets: unlocked.data.wallets.map(x => ({ id: x.id, label: x.label, kind: x.kind, net: x.net || null, netName: x.kind === 'evm' ? evmNetName(x.net || 'eth') : (x.kind === 'tron' ? 'Tron' : 'Kadena'), shown: shown.has(x.id), hasKda: !!x.kda, hasEth: !!x.eth, kdaAccount: x.kda ? x.kda.account : null, ethAddress: x.eth ? x.eth.address : null, tronAddress: x.tron ? x.tron.address : null, ledger: !!x.ledger, hasSeed: !!x.mnemonic })),
    shown: shownIds().slice()
  };
}

// La sonda de nodos de Kadena. Se arranca una vez al abrir y se repite sola.
// `swap.C` se toca a mano porque lib/swap.js se escribió con su propia copia de
// la configuración del fork: exporta `C`, así que cambiarle el nodo ahí es todo
// lo que hace falta y no hay que tocar sus cuatro funciones.
function arrancarSondaNodos() {
  const c = loadConfig();
  kdanodo.configurar({
    networkId: (c.kda.networks.find(n => n.fork) || {}).networkId || 'mainnet01',
    lista: c.kda.nodos,
    fijo: c.kda.nodoFijo
  });
  const aplicar = (url) => { try { swap.C.node = url; } catch (_) {} };
  aplicar(kdanodo.mejor());
  kdanodo.arrancar((nuevo) => {
    aplicar(nuevo);
    // Avisar a la ventana para que repinte la pantalla de Red si la tiene abierta.
    try { for (const w of BrowserWindow.getAllWindows()) w.webContents.send('nodos:cambio', kdanodo.verEstado()); } catch (_) {}
  }).then(() => aplicar(kdanodo.mejor()));
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1000, height: 760, minWidth: 860,
    icon: path.join(__dirname, 'renderer', 'icon.ico'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  win.setMenuBarVisibility(false);
  // M-1: en una wallet se DENIEGA toda navegación fuera de la app y la apertura de ventanas nuevas.
  // Los enlaces https legítimos se abren en el navegador del sistema; nunca dentro del Electron.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // Solo se navega a la PROPIA app (renderer/index.html). Antes valia cualquier file://,
  // y un enlace a un .html del disco se abria con el puente de la boveda al lado (aviso
  // de Alex, hallazgo 5).
  const PROPIA = require('url').pathToFileURL(path.join(__dirname, 'renderer', 'index.html')).href;
  win.webContents.on('will-navigate', (e, url) => {
    if (String(url).split(/[?#]/)[0] !== PROPIA) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}
// ---- Enlace koberlet://wc?uri=<wc:...> (issue #7; ver lib/wc-enlace.js) ----
// Solo RELLENA la conexion en Ajustes: no conecta ni aprueba nada.
let wcEnlace = null;
const { wcDeEnlace } = require('./lib/wc-enlace');
function wcRecibirEnlace(args) {
  const uri = (Array.isArray(args) ? args : [args]).map(wcDeEnlace).find(Boolean);
  if (!uri) return;
  wcEnlace = uri;
  const w = BrowserWindow.getAllWindows()[0];
  if (w) { if (w.isMinimized()) w.restore(); w.focus(); }
  wcAvisar('wc:enlace', {});
}
// La ventana lo recoge (al llegar o al desbloquear). Con la boveda cerrada se guarda.
ipcMain.handle('wc:enlace', () => {
  if (!unlocked || !wcEnlace) return null;
  const u = wcEnlace; wcEnlace = null; return u;
});
// macOS lo manda por evento, y puede llegar antes de que la app este lista.
app.on('open-url', (e, url) => { e.preventDefault(); wcRecibirEnlace(url); });

// Instancia ÚNICA: si ya hay una abierta, la nueva enfoca la existente y se cierra (evita ventanas duplicadas).
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const w = BrowserWindow.getAllWindows()[0]; if (w) { if (w.isMinimized()) w.restore(); w.focus(); }
    wcRecibirEnlace(argv);
  });
  // Windows: el enlace llega como argumento (al abrir o en `second-instance`).
  wcRecibirEnlace(process.argv);
  app.whenReady().then(() => {
    try {
      if (process.defaultApp) app.setAsDefaultProtocolClient('koberlet', process.execPath, [path.resolve(process.argv[1] || '.')]);
      else app.setAsDefaultProtocolClient('koberlet');
    } catch (_) {}
    createWindow(); ensureDesktopShortcut();
    arrancarSondaNodos();
    // puentes que quedaron en camino al cerrar la ultima vez: se retoma la vigilancia sin esperar a nada
    setTimeout(() => { migrarPuentesViejos().catch(() => {}).then(armarVigilantePuente); }, 5000);
    // limpiar restos de actualizaciones anteriores (_update y _update-<ts>; el bat no siempre puede borrar su propia carpeta)
    try {
      const d0 = path.dirname(app.getPath('exe'));
      for (const d of fs.readdirSync(d0)) if (d === '_update' || d.startsWith('_update-')) { try { fs.rmSync(path.join(d0, d), { recursive: true, force: true }); } catch (_) {} }
    } catch (_) {}
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
}
app.on('window-all-closed', () => { unlocked = null; if (process.platform !== 'darwin') app.quit(); });

// Acceso directo en el escritorio (Windows). Se crea UNA vez (marcador en userData);
// si el usuario lo borra a propósito, no se le vuelve a crear.
function ensureDesktopShortcut() {
  try {
    if (process.platform !== 'win32') return;
    // MARK versiona el acceso directo: al subirla, el siguiente arranque lo crea/actualiza una vez
    // (p.ej. v2-icon aplicó el icono propio a accesos ya creados). Si el usuario lo borra después, no se recrea.
    const MARK = 'v2-icon';
    const marker = path.join(app.getPath('userData'), 'shortcut.flag');
    if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === MARK) return;
    const lnk = path.join(app.getPath('desktop'), 'Koberlet.lnk');
    // Si ya hay un Koberlet.lnk apuntando a OTRA instalación, NO pisarlo (incidente 2026-07-22: extraer
    // una copia nueva en otra carpeta secuestraba el acceso directo y el usuario "perdía" sus wallets).
    if (fs.existsSync(lnk)) {
      try {
        const cur = shell.readShortcutLink(lnk);
        if (cur && cur.target && path.resolve(cur.target) !== path.resolve(app.getPath('exe'))) { fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, MARK); return; }
      } catch (_) { /* ilegible → se actualiza abajo */ }
    }
    shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? 'update' : 'create', {
      target: app.getPath('exe'), cwd: _exeDir,
      icon: path.join(__dirname, 'renderer', 'icon.ico'), iconIndex: 0,
      description: 'Koberlet — monedero multi-cadena (Kadena + EVM)'
    });
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, MARK);
  } catch (_) { /* sin escritorio o sin permisos: no es crítico */ }
}

// ---- IPC ----
// ---- MODO VISOR: mirar cuentas sin abrir la boveda -------------------------------
// Son los UNICOS handlers que no exigen `unlocked`, y pueden permitirselo porque no
// tocan la boveda, no reciben claves y no firman nada. Solo leen de la cadena
// direcciones publicas, que cualquiera puede consultar con un nodo.
//
// Existe por lo que pidio Alex en el grupo de Pact: quien tiene el saldo en frio o en
// un Ledger hoy tiene que enchufar el aparato solo para ver un numero. Eso es exponerlo
// a cambio de nada.
const DATOS = () => app.getPath('userData');

function validarDireccion(red, d) {
  if (red === 'kda') return kda.validKdaAccount(d);
  try { require('ethers').getAddress(d); return true; } catch (_) { return false; }
}

ipcMain.handle('visor:lista', () => observadas.leer(DATOS()));
ipcMain.handle('visor:anadir', (_e, { red, direccion, etiqueta } = {}) =>
  observadas.anadir(DATOS(), { red, direccion, etiqueta }, validarDireccion));
ipcMain.handle('visor:quitar', (_e, { id } = {}) => observadas.quitar(DATOS(), id));
ipcMain.handle('visor:renombrar', (_e, { id, etiqueta } = {}) => observadas.renombrar(DATOS(), id, etiqueta));

// Todo lo que se puede saber de una cuenta ajena leyendo la cadena. Cada trozo va con su
// propio catch: que falle el DCA no debe dejarte sin ver el saldo.
ipcMain.handle('visor:cuenta', async (_e, { red, direccion } = {}) => {
  if (!validarDireccion(red, String(direccion || ''))) throw new Error('Dirección no válida.');
  const c = loadConfig();
  const precios = await getPrices();
  const px = (id) => precios[id] || 0;

  if (red === 'evm') {
    const salidas = [];
    for (const net of c.evm.filter((n) => n.enabled)) {
      try {
        const b = await eth.getBalances(direccion, { rpc: await rpcDe(net), tokens: net.tokens, chainId: net.chainId });
        salidas.push({ red: net.name, color: net.color, nativo: b.native, simbolo: net.symbol,
                       usd: b.native * px(net.cg), tokens: (b.tokens || []).map((t) => ({ ...t, usd: t.amount * px(t.cg) })) });
      } catch (_) { /* esa red no responde: se sigue con las demas */ }
    }
    return { red: 'evm', direccion, bloques: salidas };
  }

  const net = c.kda.networks.find((n) => n.enabled && n.fork) || c.kda.networks.find((n) => n.enabled);
  if (!net) throw new Error('No hay ninguna red de Kadena activa.');
  const cfgDcaVisor = { node: net.node, networkId: net.networkId, chain: String(c.bridge.kda.chain),
                        modulo: c.dca.modulo, moduloOrdenes: c.dca.moduloOrdenes };
  const [saldo, tokens, planes, planesNuevo, ordenes] = await Promise.all([
    kda.getBalance(direccion, { node: net.node, networkId: net.networkId, chains: c.kda.chains }).catch(() => ({ total: 0, perChain: {} })),
    kda.getTokenBalances(direccion, { node: net.node, networkId: net.networkId, tokens: net.tokens }).catch(() => []),
    dca.planesDe(cfgDcaVisor, direccion).catch(() => []),
    dca.planesDe({ ...cfgDcaVisor, modulo: c.dca.moduloNuevo }, direccion).catch(() => []),
    dca.ordenesDe(cfgDcaVisor, direccion).catch(() => [])
  ]);
  planes.push(...(planesNuevo || []));
  // Ultimos movimientos del indexador propio. Va aparte y con su catch: si kdaindex
  // esta caido o va detras del bloque, el resto de la ficha se ensena igual.
  let movs = [], crudos = [];
  try {
    const r = await fetch(KDAINDEX + '/txs/account/' + encodeURIComponent(direccion) + '?limit=300',
      { headers: KDAINDEX_CAB, signal: AbortSignal.timeout(10000) });
    if (r.ok) {
      const j = await r.json();
      crudos = Array.isArray(j) ? j : [];
      movs = crudos.slice(0, 12).map((m) => ({
        cuando: m.blockTime, chain: m.chain, token: m.token,
        importe: Number(m.amount) || 0,
        entra: String(m.toAccount) === String(direccion),
        otra: String(m.toAccount) === String(direccion) ? m.fromAccount : m.toAccount,
        rk: m.requestKey
      }));
    }
  } catch (_) { /* sin movimientos: no es motivo para no ensenar el saldo */ }

  // Tokens que la cuenta ha MOVIDO, sacados del historial: cada transferencia dice su
  // modulo y su chain, asi que se consulta el saldo exacto en vez de barrer 20 chains.
  const vistos = new Map();
  for (const m of crudos) {
    const mod = String(m.token || '');
    if (!mod || mod === 'coin') continue;
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{1,120}$/.test(mod)) continue;   // no interpolar basura en Pact
    vistos.set(mod + '|' + m.chain, { modulo: mod, chain: String(m.chain) });
  }
  const yaEstan = new Set((tokens || []).map((t) => t.module));
  const extra = [];
  await Promise.all([...vistos.values()].filter((v) => !yaEstan.has(v.modulo)).map(async (v) => {
    try {
      const rr = await kda.local(net.node, net.networkId, v.chain, '(' + v.modulo + '.get-balance "' + direccion + '")');
      if (rr && rr.status === 'success') {
        const val = typeof rr.data === 'object' ? Number(rr.data.decimal != null ? rr.data.decimal : rr.data) : Number(rr.data);
        if (isFinite(val) && val > 0) {
          extra.push({ symbol: v.modulo.split('.').pop(), module: v.modulo, amount: val, chain: v.chain, cg: null, descubierto: true });
        }
      }
    } catch (_) { /* la cuenta ya no tiene fila en ese token */ }
  }));

  // QUIEN CONTROLA LA CUENTA. Una cuenta k: se llama asi por su clave, pero el guard se
  // puede rotar: entonces el nombre ya no dice quien manda. Para vigilar una cuenta ajena
  // o propia en frio, eso es justo lo que interesa saber, y no lo ensena ningun monedero.
  let control = null;
  try {
    const chConGasto = Object.keys(saldo.perChain || {})[0] || String(c.bridge.kda.chain);
    const rg = await kda.local(net.node, net.networkId, chConGasto, '(at "guard" (coin.details "' + direccion + '"))');
    if (rg && rg.status === 'success') {
      const g = rg.data || {};
      const claves = g.keys || (g.keyset && g.keyset.keys) || null;
      const pred = g.pred || (g.keyset && g.keyset.pred) || null;
      if (g.cgName) control = { tipo: 'capability', detalle: g.cgName };
      else if (g.keysetref) control = { tipo: 'keyset', detalle: g.keysetref.name || String(g.keysetref) };
      else if (Array.isArray(claves)) {
        const propia = direccion.startsWith('k:') && claves.length === 1
          && String(claves[0]).toLowerCase() === direccion.slice(2).toLowerCase() && pred === 'keys-all';
        control = { tipo: 'claves', firmas: claves.length, pred, cuadra: direccion.startsWith('k:') ? propia : null };
      }
    }
  } catch (_) { /* la cuenta puede no existir en esa chain */ }

  // Resumen de actividad, sacado del mismo historial que ya se pidio.
  let actividad = null;
  if (crudos.length) {
    const kdaSolo = crudos.filter((m) => m.token === 'coin');
    const dentro = kdaSolo.filter((m) => String(m.toAccount) === String(direccion));
    const fuera = kdaSolo.filter((m) => String(m.fromAccount) === String(direccion));
    actividad = {
      total: crudos.length,
      entradas: dentro.length, salidas: fuera.length,
      entrado: dentro.reduce((n, m) => n + (Number(m.amount) || 0), 0),
      salido: fuera.reduce((n, m) => n + (Number(m.amount) || 0), 0),
      ultimo: crudos[0] && crudos[0].blockTime,
      primero: crudos[crudos.length - 1] && crudos[crudos.length - 1].blockTime
    };
  }

  const tokensUsd = (tokens || []).reduce((n, t) => n + (t.cg ? t.amount * px(t.cg) : 0), 0);
  return {
    red: 'kda', direccion, redNombre: net.name, movimientos: movs, control, actividad,
    nativo: saldo.total, porChain: saldo.perChain, usd: saldo.total * px('kadena'),
    usdTotal: saldo.total * px('kadena') + tokensUsd,
    tokens: (tokens || []).map((t) => ({ symbol: t.symbol, amount: t.amount, usd: t.cg ? t.amount * px(t.cg) : 0, descubierto: false }))
      .concat(extra.map((t) => ({ symbol: t.symbol, amount: t.amount, usd: 0, chain: t.chain, descubierto: true }))),
    planes: (planes || []).filter((x) => x.status !== 'closed').map((x) => ({
      id: x.id, estado: x.status, cuota: x.quota, periodo: x.period, balance: x.balance,
      proxima: x['next-buy'], gastado: x.spent, recibido: x.received,
      buys: x.buys, tokenIn: dca.refMod(x['token-in']), tokenOut: dca.refMod(x['token-out']) })),
    ordenes: (ordenes || []).map((o) => ({ id: o.id, entra: o['amount-in'], precio: o['trigger-price'],
      tokenIn: dca.refMod(o['token-in']), tokenOut: dca.refMod(o['token-out']) }))
  };
});

ipcMain.handle('vault:status', () => ({ exists: vault.existe(VAULT()), unlocked: !!unlocked, config: loadConfig() }));

ipcMain.handle('vault:setup', async (_e, { passphrase, kind, net }) => {
  if (vault.existe(VAULT())) backupVault(); // salvaguarda: nunca machacar una bóveda existente (p.ej. doble-submit) sin respaldo con fecha
  const { mnemonic, kda: k, eth: e, tron: tr } = await wallets.createNew(kind);
  const id = crypto.randomUUID();
  const w = { id, label: kind === 'kda' ? 'Mi wallet KDA' : (kind === 'tron' ? 'Mi wallet Tron' : 'Mi wallet ' + evmNetName(net || 'eth')), kind, kda: k, eth: e };
  if (kind === 'evm') w.net = net || 'eth';
  if (kind === 'tron') w.tron = tr;
  w.mnemonic = mnemonic; // se guarda cifrada en la bóveda para poder volver a verla (Seguridad → Ver semilla)
  vault.crear(VAULT(), passphrase, { wallets: [w], active: id, shown: [id] });
  if (kind === 'evm') enableEvmNet(net || 'eth');
  return { ok: true, mnemonic };
});

ipcMain.handle('vault:unlock', (_e, { passphrase }) => {
  const opened = vault.abrir(VAULT(), passphrase); // lanza si passphrase mala
  const { data, changed } = migrate(opened.data);
  unlocked = { key: opened.key, salt: opened.salt, params: opened.params, data };
  if (changed) { try { backupVault(); } catch (_) {} saveVault(); } // persiste el formato normalizado (una wallet = una red)
  armAutoLock();
  return { ok: true, view: view() };
});
ipcMain.handle('vault:lock', () => { unlocked = null; if (lockTimer) { clearTimeout(lockTimer); lockTimer = null; } return { ok: true }; });

// ---- Copia de seguridad cifrada, portable (lib/backup.js) ----
// Exportar: cifra TODAS las wallets (semillas/claves) con una contraseña DEDICADA elegida por el
// usuario y las guarda en un archivo .kbk donde él elija. Requiere la bóveda desbloqueada.
ipcMain.handle('backup:export', async (_e, { password }) => {
  if (!unlocked) throw new Error('Desbloquea la bóveda antes de exportar la copia.');
  const text = backup.crearBackup(password, unlocked.data, { creado: new Date().toISOString(), app: 'Koberlet ' + app.getVersion() });
  const win = BrowserWindow.getFocusedWindow();
  const stamp = new Date().toISOString().slice(0, 10);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Guardar copia de seguridad cifrada',
    defaultPath: `koberlet-backup-${stamp}.kbk`,
    filters: [{ name: 'Copia Koberlet', extensions: ['kbk'] }]
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  fs.writeFileSync(filePath, text, { mode: 0o600 });
  return { ok: true, path: filePath, count: unlocked.data.wallets.length };
});

// Importar/RESTAURAR: elige un .kbk, lo descifra con su contraseña. Si NO hay bóveda (PC nuevo,
// recuperación desde cero) crea la bóveda local con ESA MISMA contraseña -> el usuario solo
// recuerda una. Si ya hay bóveda abierta, FUSIONA las wallets que falten (no borra nada).
ipcMain.handle('backup:import', async (_e, { password }) => {
  const win = BrowserWindow.getFocusedWindow();
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Elegir copia de seguridad',
    properties: ['openFile'],
    filters: [{ name: 'Copia Koberlet', extensions: ['kbk', 'json'] }]
  });
  if (canceled || !filePaths || !filePaths[0]) return { ok: false, canceled: true };
  const text = fs.readFileSync(filePaths[0], 'utf8');
  const { data } = backup.abrirBackup(text, password); // lanza si la contraseña es mala o el archivo fue manipulado
  if (!data || !Array.isArray(data.wallets) || !data.wallets.length) throw new Error('La copia no contiene wallets.');
  const restored = migrate(data).data; // normaliza el formato (una wallet = una red)
  if (unlocked) {
    const dup = (w) => unlocked.data.wallets.some(x => (w.kda && x.kda && x.kda.account === w.kda.account) || (w.eth && x.eth && x.eth.address === w.eth.address) || (w.tron && x.tron && x.tron.address === w.tron.address));
    let added = 0;
    for (const w of restored.wallets) { if (!dup(w)) { if (!unlocked.data.wallets.some(x => x.id === w.id)) { unlocked.data.wallets.push(w); added++; } } }
    unlocked.data.shown = unlocked.data.wallets.map(w => w.id);
    saveVault();
    return { ok: true, mode: 'merge', added, total: unlocked.data.wallets.length, view: view() };
  }
  // recuperación desde cero: la contraseña del backup pasa a ser la de la bóveda local
  if (vault.existe(VAULT())) backupVault();
  vault.crear(VAULT(), password, restored);
  const opened = vault.abrir(VAULT(), password);
  unlocked = { key: opened.key, salt: opened.salt, params: opened.params, data: opened.data };
  armAutoLock();
  return { ok: true, mode: 'restore', total: restored.wallets.length, view: view() };
});
// M-2: el renderer avisa de actividad del usuario (throttled) para reiniciar el temporizador de auto-bloqueo.
ipcMain.on('activity:ping', () => touchActivity());

// Multi-wallet
ipcMain.handle('wallet:list', () => view());
// Marca/desmarca una wallet como visible en el dashboard (pueden ser varias a la vez).
ipcMain.handle('wallet:shown', (_e, { id, shown }) => {
  const set = new Set(shownIds());
  if (shown) set.add(id); else set.delete(id);
  if (!set.size) set.add(id); // no dejar el dashboard vacío del todo
  unlocked.data.shown = unlocked.data.wallets.filter(w => set.has(w.id)).map(w => w.id);
  saveVault(); return view();
});
ipcMain.handle('wallet:rename', (_e, { id, label }) => {
  const w = unlocked.data.wallets.find(x => x.id === id);
  if (!w) throw new Error('Wallet no encontrada.');
  const l = String(label || '').trim();
  if (l) { w.label = l; saveVault(); }
  return view();
});
ipcMain.handle('wallet:remove', (_e, { id }) => {
  if (unlocked.data.wallets.length <= 1) throw new Error('No puedes borrar la última wallet.');
  unlocked.data.wallets = unlocked.data.wallets.filter(w => w.id !== id);
  unlocked.data.shown = (unlocked.data.shown || []).filter(x => x !== id);
  if (!unlocked.data.shown.length) unlocked.data.shown = [unlocked.data.wallets[0].id];
  if (unlocked.data.active === id) unlocked.data.active = unlocked.data.wallets[0].id;
  saveVault(); return view();
});
const addShown = (id) => { const s = new Set(shownIds()); s.add(id); unlocked.data.shown = unlocked.data.wallets.filter(w => s.has(w.id)).map(w => w.id); };
ipcMain.handle('wallet:create', async (_e, { label, kind, net }) => {
  const { mnemonic, kda: k, eth: e, tron: tr } = await wallets.createNew(kind);
  const id = crypto.randomUUID();
  const w = { id, label: label || (kind === 'kda' ? 'Nueva KDA' : (kind === 'tron' ? 'Nueva Tron' : 'Nueva ' + evmNetName(net || 'eth'))), kind, kda: k, eth: e };
  if (kind === 'evm') { w.net = net || 'eth'; enableEvmNet(w.net); }
  if (kind === 'tron') w.tron = tr;
  w.mnemonic = mnemonic; // ídem: queda en la bóveda cifrada
  unlocked.data.wallets.push(w); addShown(id);
  unlocked.data.active = id; saveVault();
  return { view: view(), mnemonic }; // la semilla se muestra UNA vez para que la anote
});
ipcMain.handle('wallet:import-mnemonic', async (_e, { label, mnemonic, kind, net, index, method }) => {
  const { kda: k, eth: e, tron: tr } = await wallets.deriveAt(mnemonic, index || 0, method || 'chainweaver');
  const id = crypto.randomUUID();
  const w = { id, label: label || 'Importada', kind: kind || 'kda', kda: (kind === 'evm' || kind === 'tron') ? null : k, eth: kind === 'evm' ? e : null };
  if (kind === 'evm') { w.net = net || 'eth'; enableEvmNet(w.net); }
  if (kind === 'tron') w.tron = tr;
  if (w.tron && unlocked.data.wallets.some(x => x.tron && x.tron.address === w.tron.address)) throw new Error('Esa cuenta de Tron ya está añadida.');
  w.mnemonic = String(mnemonic).trim().split(/\s+/).join(' ');
  unlocked.data.wallets.push(w); addShown(id); unlocked.data.active = id; saveVault(); return view();
});
// Busca una cuenta CONCRETA dentro de la semilla: prueba índices 0..max en ambos métodos y devuelve el que la genera (sin consultar saldo, rápido).
ipcMain.handle('seed:find', async (_e, { mnemonic, kind, net, target, maxIndex }) => {
  if (!unlocked) throw new Error('bloqueado');
  const tgt = String(target || '').trim().toLowerCase();
  if (!tgt) throw new Error('Indica la cuenta a buscar.');
  const max = Math.min(Math.max(maxIndex || 30, 1), 100);
  const methods = kind === 'evm' ? ['evm'] : (kind === 'tron' ? ['tron'] : ['chainweaver', ...wallets.SLIP_METHODS]);
  for (let i = 0; i < max; i++) {
    for (const m of methods) {
      const id = kind === 'evm' ? wallets.deriveEth(mnemonic, i).address : (kind === 'tron' ? wallets.deriveTron(mnemonic, i).address : (await wallets.deriveKda(mnemonic, i, m)).account);
      if (id.toLowerCase() === tgt) return { found: true, index: i, method: m, id };
    }
  }
  // Por ultimo, la derivacion ANTIGUA de Chainweaver (la de eckoWALLET). Va aparte y al final
  // porque es lenta (~0,25 s por indice) y la raiz se calcula una sola vez para todos.
  if (kind !== 'evm' && kind !== 'tron') {
    const root = await wallets.legacyRoot(mnemonic);
    for (let i = 0; i < max; i++) {
      const id = await wallets.legacyAccount(root, i);
      if (id.toLowerCase() === tgt) return { found: true, index: i, method: wallets.METODO_ANTIGUO, id };
    }
  }
  return { found: false, scanned: max };
});
// Escáner de cuentas de una semilla. Para KDA prueba AMBOS métodos (Chainweaver y eckoWallet); devuelve cada cuenta con su saldo.
ipcMain.handle('seed:accounts', async (_e, { mnemonic, kind, net, start, count }) => {
  if (!unlocked) throw new Error('bloqueado');
  const c = loadConfig(); const s = Math.max(0, start | 0); const n = Math.min(Math.max(count || 5, 1), 10);
  const idxs = Array.from({ length: n }, (_, k) => s + k);
  if (kind === 'evm') {
    const nd = c.evm.find(x => x.key === (net || 'eth')) || c.evm[0];
    return Promise.all(idxs.map(async (i) => {
      const e = wallets.deriveEth(mnemonic, i);
      let amount = 0;
      try { const b = await eth.getBalances(e.address, { rpc: await rpcDe(nd), tokens: nd.tokens, chainId: nd.chainId }); amount = b.native + b.tokens.reduce((sm, t) => sm + t.amount, 0); } catch (_) {}
      return { index: i, method: 'evm', id: e.address, amount, unit: nd.symbol };
    }));
  }
  if (kind === 'tron') {
    // En serie, no en paralelo: el nodo público de Tron solo deja 3 peticiones por segundo.
    const out = [];
    for (const i of idxs) {
      const tr = wallets.deriveTron(mnemonic, i);
      let amount = 0;
      try { const b = await tron.getBalances(tr.address, c.tron); amount = b.native; } catch (_) {}
      out.push({ index: i, method: 'tron', id: tr.address, amount, unit: 'TRX' });
    }
    return out;
  }
  const nets = c.kda.networks.filter(x => x.enabled);
  const jobs = [];
  for (const i of idxs) for (const m of ['chainweaver', 'ecko', wallets.METODO_ANTIGUO]) jobs.push({ i, m });
  return Promise.all(jobs.map(async ({ i, m }) => {
    const k = await wallets.deriveKda(mnemonic, i, m);
    let amount = 0;
    await Promise.all(nets.map(async (nd) => { try { const r = await kda.getBalance(k.account, { node: nd.node, networkId: nd.networkId, chains: c.kda.chains }); amount += r.total; } catch (_) {} }));
    return { index: i, method: m, id: k.account, amount, unit: 'KDA' };
  }));
});
// ---- Ledger: leer cuenta del aparato e importarla como wallet (sin clave en la bóveda; firma el aparato) ----
ipcMain.handle('ledger:peek', async (_e, { kind, index, verify }) => {
  if (!unlocked) throw new Error('bloqueado');
  const acc = await ledger().getAccount(kind === 'evm' ? 'evm' : 'kda', Math.max(0, index | 0), !!verify);
  return { account: acc.account || acc.address, index: acc.index };
});
ipcMain.handle('ledger:import', async (_e, { label, kind, net, index }) => {
  if (!unlocked) throw new Error('bloqueado');
  const k = kind === 'evm' ? 'evm' : 'kda';
  const acc = await ledger().getAccount(k, Math.max(0, index | 0), false);
  const w = { id: crypto.randomUUID(), label: label || ('Ledger #' + (index | 0)), kind: k, ledger: true, hwIndex: Math.max(0, index | 0), kda: null, eth: null };
  if (k === 'kda') w.kda = { account: acc.account, public: acc.public }; // SIN secret: la privada vive en el aparato
  else { w.eth = { address: acc.address, public: acc.public }; w.net = net || 'eth'; enableEvmNet(w.net); }
  const dup = unlocked.data.wallets.find(x => (w.kda && x.kda && x.kda.account === w.kda.account) || (w.eth && x.eth && x.eth.address === w.eth.address));
  if (dup) throw new Error('Esa cuenta ya está añadida como "' + dup.label + '".');
  unlocked.data.wallets.push(w); addShown(w.id); unlocked.data.active = w.id; saveVault();
  return { view: view(), account: w.kda ? w.kda.account : w.eth.address };
});

ipcMain.handle('wallet:import-privkey', (_e, { label, kind, net, priv }) => {
  const w = { id: crypto.randomUUID(), label: label || 'Importada', kda: null, eth: null };
  if (kind === 'kda') { w.kind = 'kda'; w.kda = wallets.kdaFromPriv(priv); }
  else if (kind === 'evm') { w.kind = 'evm'; w.eth = wallets.ethFromPriv(priv); w.net = net || 'eth'; enableEvmNet(w.net); }
  else if (kind === 'tron') {
    w.kind = 'tron'; w.tron = wallets.tronFromPriv(priv);
    if (unlocked.data.wallets.some(x => x.tron && x.tron.address === w.tron.address)) throw new Error('Esa cuenta de Tron ya está añadida.');
  }
  else throw new Error('Cadena no válida.');
  unlocked.data.wallets.push(w); addShown(w.id); unlocked.data.active = w.id; saveVault(); return view();
});

// Exportar privada: EXIGE reintroducir la contraseña de la bóveda
ipcMain.handle('wallet:export', (_e, { passphrase, walletId, chain }) => {
  if (!unlocked) throw new Error('bloqueado');
  if (!passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (w.ledger) throw new Error('Esta wallet es de Ledger: su clave privada vive dentro del aparato y no se puede exportar desde aquí.');
  const acc = w[chain];
  if (!acc) throw new Error('Esta wallet no tiene cuenta ' + chain.toUpperCase() + '.');
  // La semilla solo existe en wallets creadas o importadas por semilla desde que se guarda; las demás devuelven null.
  return { chain, secret: acc.secret, mnemonic: w.mnemonic || null, public: acc.public, id: chain === 'kda' ? acc.account : acc.address };
});

// Por que falló una red, en corto y legible. Antes esto se tiraba a la basura y la tarjeta
// solo decia "sin conexion", que ademas mentia: cualquier excepcion pinta ese cartel, tambien
// las que no llegan a tocar la red. Sin el motivo no hay forma de distinguir un nodo caido de
// un fallo nuestro, ni para el usuario ni para quien da soporte.
const motivo = (e) => String((e && (e.shortMessage || e.message)) || e || 'error').replace(/\s+/g, ' ').slice(0, 160);

// Dashboard: un BLOQUE (tarjeta) por cada red de cada wallet visible. Varias wallets a la vez.
// TOPE DE TIEMPO (2.17.1). Ninguna lectura de saldos tenia limite: un solo nodo colgado dejaba
// el panel en «Cargando saldos…» para siempre (07-12-2026). Con tope, esa tarjeta sale con error
// y las demas cargan. 20 s sobra: una lectura normal tarda menos de 1.
function tope(promesa, que, ms = 20000) {
  let t;
  const reloj = new Promise((_, no) => { t = setTimeout(() => no(new Error('Sin respuesta de ' + que + ' en ' + Math.round(ms / 1000) + ' s')), ms); });
  return Promise.race([promesa, reloj]).finally(() => clearTimeout(t));
}
ipcMain.handle('balances', async () => {
  if (!unlocked) throw new Error('bloqueado');
  const c = loadConfig();
  const prices = await getPrices();
  const px = (id) => prices[id] || 0;
  const blocks = []; let total = 0;

  // LAS CARTERAS DE ETHEREUM, TODAS A LA VEZ (19-12-2026). Iban una detras de otra dentro del
  // bucle, y cada una abria su propio viaje al nodo: con cuatro carteras eran cuatro tandas
  // seguidas contra el MISMO servidor gratis, que cuenta las peticiones por IP y respondia 429
  // «demasiadas peticiones» aunque desde fuera estuviera perfecto. Lanzadas juntas, ethers las
  // agrupa en los mismos envios y el panel hace una fraccion de las peticiones. Se guardan las
  // promesas y abajo se esperan EN ORDEN, asi que las tarjetas salen colocadas igual que antes.
  const evmPedidos = new Map();
  for (const w of shownWallets()) {
    if (w.kind !== 'evm' || !w.eth) continue;
    for (const n of c.evm.filter(x => x.enabled)) {
      const p = tope((async () => eth.getBalances(w.eth.address, { rpc: await rpcDe(n), tokens: n.tokens, chainId: n.chainId }))(), n.name);
      // Sin esto, una red que falle antes de que nadie la espere sale por consola como
      // «unhandled rejection» y en Electron eso se ve. El error se guarda y se suelta al esperar.
      p.catch(() => {});
      evmPedidos.set(w.id + '|' + n.key, p);
    }
  }

  for (const w of shownWallets()) {
    if (w.kind === 'kda' && w.kda) {
      for (const net of c.kda.networks.filter(n => n.enabled)) {
        try {
          const k = await tope(kda.getBalance(w.kda.account, { node: net.node, networkId: net.networkId, chains: c.kda.chains }), 'Kadena');
          let tokens = [];
          if (net.fork) { // el fork tiene los tokens del puente (kb-*) en chain 2
            const kbs = await tope(bridge.getKadenaBalances({ node: net.node, networkId: net.networkId, chain: c.bridge.kda.chain, routes: c.bridge.routes, account: w.kda.account }), 'el puente');
            tokens = kbs.filter(t => t.balance > 0).map(t => { const rt = c.bridge.routes.find(r => r.symbol === t.symbol); return { symbol: 'kb-' + t.symbol, amount: t.balance, usd: t.balance * px(rt.cg) }; });
          }
          // Tokens fungibles KDA del catálogo del código (PCO y futuros). Se muestran SIEMPRE
          // (aunque 0) porque son una lista curada: así el usuario ve que están soportados.
          if (Array.isArray(net.tokens) && net.tokens.length) {
            const kt = await tope(kda.getTokenBalances(w.kda.account, { node: net.node, networkId: net.networkId, tokens: net.tokens }), 'los tokens');
            for (const t of kt) {
              const def = net.tokens.find(x => x.symbol === t.symbol) || {};
              if (def.soloConSaldo && !(t.amount > 0)) continue;
              tokens.push({ symbol: t.symbol, amount: t.amount, usd: t.cg ? t.amount * px(t.cg) : 0 });
            }
          }
          // Cualquier token que soporte el Mercado, solo si hay saldo (lo que compra el DCA,
          // lo que se cambia en el Mercado...). Valorado al precio de su pool contra KDA.
          // Si el mercado no se puede leer, la tarjeta sale igual sin estas filas.
          if (net.fork) {
            try {
              const { m, cfg: dcfg } = await tope(mercadoDex(), 'el Mercado');
              const ya = new Set(tokens.map(t => String(t.symbol).toLowerCase()));
              const s = await tope(dex.saldosMercado(dcfg, w.kda.account, m.tokens.map(t => t.modulo)), 'el Mercado');
              for (const t of m.tokens) {
                const v = s[t.modulo];
                if (!(v > 0) || ya.has(String(t.simbolo).toLowerCase())) continue;
                tokens.push({ symbol: t.simbolo, amount: v, usd: v * t.precioKda * px('kadena') });
              }
            } catch (_) { /* sin mercado: solo las filas de siempre */ }
          }
          // Red de pruebas (devnet): saldos ficticios, no suman al total.
          const usd = net.pruebas ? 0 : k.total * px('kadena') + tokens.reduce((s, t) => s + t.usd, 0);
          blocks.push({ walletId: w.id, walletLabel: w.label, kind: 'kda', knet: net.key, name: net.name, color: net.color, address: w.kda.account, native: k.total, perChain: k.perChain, tokens, usd });
          total += usd;
        } catch (e) { blocks.push({ walletId: w.id, walletLabel: w.label, kind: 'kda', knet: net.key, name: net.name, color: net.color, address: w.kda.account, native: 0, perChain: {}, tokens: [], usd: 0, error: true, errorMsg: motivo(e) }); }
      }
    } else if (w.kind === 'evm' && w.eth) {
      for (const n of c.evm.filter(x => x.enabled)) {
        try {
          const b = await evmPedidos.get(w.id + '|' + n.key);
          const tokens = b.tokens.map(t => ({ ...t, usd: t.amount * px((n.tokens.find(x => x.symbol === t.symbol) || {}).cg) }));
          const nativeUsd = b.native * px(n.cg);
          const usd = nativeUsd + tokens.reduce((s, t) => s + t.usd, 0);
          blocks.push({ walletId: w.id, walletLabel: w.label, kind: 'evm', key: n.key, name: n.name, color: n.color, symbol: n.symbol, address: w.eth.address, native: b.native, nativeUsd, tokens, usd });
          total += usd;
        } catch (e) { blocks.push({ walletId: w.id, walletLabel: w.label, kind: 'evm', key: n.key, name: n.name, color: n.color, symbol: n.symbol, address: w.eth.address, native: 0, nativeUsd: 0, tokens: [], usd: 0, error: true, errorMsg: motivo(e) }); }
      }
    } else if (w.kind === 'tron' && w.tron) {
      const n = c.tron;
      const base = { walletId: w.id, walletLabel: w.label, kind: 'tron', key: 'tron', name: n.name, color: n.color, symbol: n.symbol, address: w.tron.address };
      try {
        const b = await tope(tron.getBalances(w.tron.address, n), 'Tron');
        // Los tokens se enseñan aunque estén a 0 (lista curada): así se ve que USDT está soportado.
        const tokens = b.tokens.map(t => ({ ...t, usd: t.amount * px((n.tokens.find(x => x.address === t.address) || {}).cg) }));
        const nativeUsd = b.native * px(n.cg);
        const usd = nativeUsd + tokens.reduce((s, t) => s + t.usd, 0);
        blocks.push({ ...base, native: b.native, nativeUsd, tokens, usd, activada: b.activada, energia: b.energia, banda: b.banda, ajena: b.ajena });
        total += usd;
      } catch (e) { blocks.push({ ...base, native: 0, nativeUsd: 0, tokens: [], usd: 0, error: true, errorMsg: motivo(e) }); }
    }
  }
  return { blocks, total };
});

ipcMain.handle('send:kda', async (_e, { passphrase, walletId, kdaNet, chain, to, amount }) => {
  if (!unlocked) throw new Error('bloqueado');
  const c = loadConfig(); const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  // Wallet Ledger: la confirmación es FÍSICA en el aparato; la contraseña de la bóveda no aplica (la clave no está en ella).
  if (!w.ledger && !passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  const net = c.kda.networks.find(n => n.key === kdaNet) || c.kda.networks.find(n => n.enabled) || c.kda.networks[0];
  if (!w.kda) throw new Error('Esta wallet no tiene cuenta KDA.');
  let r;
  if (w.ledger) {
    // Wallet Ledger: la app Kadena del aparato construye y firma la transferencia (solo destinos k:).
    if (!String(to).startsWith('k:')) throw new Error('Con Ledger el destino debe ser una cuenta k:… (la app del aparato firma contra su pubkey).');
    kda.assertKdaAccount(to, 'destino');
    const amt = kda.canonDecimal(amount).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '.0'); // recortado: es lo que muestra la pantallita
    const pact = await ledger().signKdaTransfer({
      index: w.hwIndex, isCreate: true, toPubkey: String(to).slice(2), amount: amt,
      chainId: Number(chain), networkId: net.networkId, gasPrice: '1.0e-8', gasLimit: '2500', ttl: '600',
      creationTime: await ktime.creationTime(net.node, net.networkId, chain), nonce: 'koberlet-ledger:' + Date.now()
    });
    r = await kda.sendSigned({ node: net.node, networkId: net.networkId, chain, cmdObj: pact });
  } else {
    // Para destinos k: usamos transfer-create (crea la cuenta si no existe; si existe, exige su mismo guard).
    const fn = to.startsWith('k:') ? kda.transferCreate : kda.transfer;
    r = await fn({ node: net.node, networkId: net.networkId, chain, from: w.kda.account, to, amount, secretHex: w.kda.secret, publicHex: w.kda.public });
  }
  // Esperamos al minado para poder avisar si la tx falla en cadena (antes el fallo era silencioso)
  const res = await kda.pollResult({ node: net.node, networkId: net.networkId, chain, requestKey: r.requestKey, tries: 20 });
  if (res && res.result && res.result.status === 'failure') {
    throw new Error('La transacción falló en cadena: ' + ((res.result.error && res.result.error.message) || 'error desconocido'));
  }
  logHistory({ type: 'send-kda', wallet: w.label, desc: `Envío ${amount} KDA · chain ${chain} · ${net.name}`, to, id: r.requestKey });
  return { ...r, status: res ? 'success' : 'pending' };
});

// Envío de un TOKEN fungible KDA (PCO y futuros). El símbolo llega del renderer, pero el
// MÓDULO/chain/precisión se leen del catálogo del DEFAULT (no del renderer) — modelo Alex #4.
ipcMain.handle('send:kdatoken', async (_e, { passphrase, walletId, symbol, to, amount }) => {
  if (!unlocked) throw new Error('bloqueado');
  const c = loadConfig(); const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (!w.kda) throw new Error('Esta wallet no tiene cuenta KDA.');
  // Ledger: el aparato no puede mostrar código Pact arbitrario (firma ciega) → bloqueado, como mercado/puente.
  if (w.ledger) throw new Error('El envío de tokens KDA con Ledger no está disponible todavía (la app del aparato no muestra código de contrato). Usa una wallet de semilla o clave privada.');
  if (!passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  let tok = null, net = null;
  for (const n of c.kda.networks) { const f = (n.tokens || []).find(t => t.symbol === symbol); if (f) { tok = f; net = n; break; } }
  // Los kb-* (kb-USDC, kb-USDT…) no están en el catálogo por red: sus datos viven en las rutas
  // del puente, y por eso antes no se podían enviar. Son fungible-v2 corrientes (verificado en
  // cadena el 26/08/2026, con la precisión del módulo igual a `decimals` de la ruta), así que se
  // envían con el mismo transfer que PCO. El módulo sale de `c.bridge`, que loadConfig fuerza
  // desde el DEFAULT del código: el renderer no puede colar un contrato de token hostil (Alex #4).
  if (!tok && /^kb-/.test(String(symbol))) {
    const rt = (c.bridge.routes || []).find(r => 'kb-' + r.symbol === symbol);
    net = c.kda.networks.find(n => n.enabled && n.fork) || null;   // los kb-* solo viven en el fork
    if (rt && net) tok = { symbol, module: bridge.NS + '.' + rt.kadenaModule, precision: rt.decimals, chain: c.bridge.kda.chain, cg: rt.cg };
  }
  if (!tok || !net) throw new Error('Token KDA no reconocido: ' + symbol);
  // El token puede vivir en cualquier chain: enviar desde la que tenga más saldo del remitente.
  const bal = await kda.getTokenBalances(w.kda.account, { node: net.node, networkId: net.networkId, tokens: [tok] });
  const pc = (bal[0] && bal[0].perChain) || {};
  const sendChain = Object.keys(pc).sort((a, b) => pc[b] - pc[a])[0];
  if (sendChain === undefined) throw new Error('No tienes saldo de ' + symbol + ' en ninguna chain.');
  if (Number(amount) > (pc[sendChain] || 0) + 1e-12) throw new Error(`En la chain ${sendChain} solo tienes ${pc[sendChain]} ${symbol}. Envía como mucho eso (el saldo no se junta entre chains todavía).`);
  const r = await kda.transferToken({ node: net.node, networkId: net.networkId, chain: sendChain, module: tok.module,
    from: w.kda.account, to, amount, secretHex: w.kda.secret, publicHex: w.kda.public, precision: tok.precision });
  const res = await kda.pollResult({ node: net.node, networkId: net.networkId, chain: sendChain, requestKey: r.requestKey, tries: 20 });
  if (res && res.result && res.result.status === 'failure') throw new Error('La transacción falló en cadena: ' + ((res.result.error && res.result.error.message) || 'error desconocido'));
  logHistory({ type: 'send-kdatoken', wallet: w.label, desc: `Envío ${amount} ${symbol} · chain ${sendChain} · ${net.name}`, to, id: r.requestKey });
  return { ...r, status: res ? 'success' : 'pending' };
});

// ---- DCA de KoberluSW ----
// La red y el modulo salen del DEFAULT; el renderer solo elige wallet e importes.
// Hay DOS contratos: dca2 (KDA <-> kb-USDC, con gasolinera) y dca3 (kb-ETH, FLUX y bro,
// siempre contra KDA, y el gas lo paga el usuario porque la gasolinera solo admite dca2).
// El renderer puede decir en cual esta un plan, pero solo se acepta uno de esos dos.
function cfgDca(modulo) {
  const c = loadConfig();
  const net = c.kda.networks.find(n => n.key === c.dca.red) || c.kda.networks.find(n => n.fork);
  if (!net) throw new Error('La red del DCA no esta configurada.');
  const m = modulo || c.dca.modulo;
  if (m !== c.dca.modulo && m !== c.dca.moduloNuevo) throw new Error('Contrato DCA desconocido.');
  const nuevo = m === c.dca.moduloNuevo;
  return { cfg: { node: net.node, networkId: net.networkId, chain: String(c.bridge.kda.chain), modulo: m,
                  moduloOrdenes: c.dca.moduloOrdenes, gasolinera: nuevo ? null : c.dca.gasolinera }, c, net };
}
// Los planes de los dos contratos, cada uno marcado con el suyo.
async function planesDcaDe(c, cfg, cuenta) {
  const [viejos, nuevos] = await Promise.all([
    dca.planesDe(cfg, cuenta).catch(() => []),
    dca.planesDe({ ...cfg, modulo: c.dca.moduloNuevo, gasolinera: null }, cuenta).catch(() => [])
  ]);
  const planes = (viejos || []).map(p => ({ ...p, modulo: c.dca.modulo }))
    .concat((nuevos || []).map(p => ({ ...p, modulo: c.dca.moduloNuevo })));
  // El precio limite vive en otra tabla del contrato: una lectura mas por plan vivo.
  // Si no se puede leer, null: la pantalla dice "sin leer", no "sin limite".
  await Promise.all(planes.map(async (p) => {
    if (p.status === 'closed') { p.limite = 0; return; }
    p.limite = await dca.limiteDe({ ...cfg, modulo: p.modulo }, p.id).catch(() => null);
  }));
  return planes;
}
// Precisiones por modulo, para el decimal canonico del topup.
function precisionesDca(c) {
  const m = {};
  for (const t of Object.values(c.dca.tokens)) m[t.modulo] = t.precision;
  return m;
}
function walletDca(walletId) {
  if (!unlocked) throw new Error('bloqueado');
  const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (!w || !w.kda) throw new Error('Esta wallet no tiene cuenta KDA.');
  // Ledger fuera, como Mercado y Puente: el aparato no muestra codigo de contrato.
  if (w.ledger) throw new Error('El DCA con Ledger no esta disponible: el aparato no puede mostrar la llamada al contrato y seria firma ciega.');
  return w;
}
ipcMain.handle('dca:estado', async (_e, { walletId } = {}) => {
  const { cfg, c } = cfgDca();
  const w = (unlocked && (unlocked.data.wallets.find(x => x.id === walletId) || active())) || null;
  const cuenta = w && w.kda ? w.kda.account : null;
  const [planes, ordenes, pausado] = await Promise.all([
    cuenta ? planesDcaDe(c, cfg, cuenta) : Promise.resolve([]),
    cuenta ? dca.ordenesDe(cfg, cuenta).catch(() => []) : Promise.resolve([]),
    dca.pausado(cfg).catch(() => null)
  ]);
  return { cuenta, pausado, ordenes: ordenes || [], comision: c.dca.comision, web: c.dca.web, limites: dca.LIMITES,
           tokens: c.dca.tokens, planes: (planes || []).map(p => ({ ...p, tokenIn: dca.refMod(p['token-in']), tokenOut: dca.refMod(p['token-out']) })) };
});
// Resumen para el Panel: planes DCA y ordenes limite abiertas de las wallets visibles.
// Una sola lectura de list-open para todas, que devuelve las de todo el mundo y se
// reparte aqui: asi no se pregunta a la cadena una vez por wallet.
ipcMain.handle('dca:panel', async () => {
  if (!unlocked) return { filas: [] };
  const { cfg, c } = cfgDca();
  const vistas = unlocked.data.wallets.filter(w => w.kda && (unlocked.data.shown || []).includes(w.id));
  const wallets = vistas.length ? vistas : unlocked.data.wallets.filter(w => w.kda);
  if (!wallets.length) return { filas: [] };
  // list-open devuelve las ordenes de TODO el mundo: se pide UNA vez y se reparte.
  let abiertas = [];
  try { abiertas = await dca.todasLasOrdenes(cfg); } catch (_) {}
  const filas = [];
  for (const w of wallets) {
    const planes = await planesDcaDe(c, cfg, w.kda.account);
    const ords = abiertas.filter(o => String(o.owner) === String(w.kda.account));
    const vivos = (planes || []).filter(p => p.status !== 'closed');
    if (!vivos.length && !ords.length) continue;
    filas.push({
      wallet: w.label, cuenta: w.kda.account,
      planes: vivos.map(p => ({ id: p.id, estado: p.status, cuota: p.quota, periodo: p.period,
        balance: p.balance, buys: p.buys, tokenIn: dca.refMod(p['token-in']), tokenOut: dca.refMod(p['token-out']) })),
      ordenes: (ords || []).map(o => ({ id: o.id, entra: o['amount-in'], precio: o['trigger-price'],
        estado: o.status, tokenIn: dca.refMod(o['token-in']), tokenOut: dca.refMod(o['token-out']) }))
    });
  }
  return { filas };
});
ipcMain.handle('dca:crear', async (_e, { passphrase, walletId, de, a, deposito, cuota, periodo, slippage } = {}) => {
  const w = walletDca(walletId);
  if (!passOk(passphrase)) throw new Error('Contrasena incorrecta.');
  const c0 = loadConfig();
  const tIn = c0.dca.tokens[de], tOut = c0.dca.tokens[a];
  if (!tIn || !tOut) throw new Error('Ese par no esta soportado por el DCA.');
  // El contrato lo decide el par, nunca el renderer.
  const nuevo = !!(tIn.nuevo || tOut.nuevo);
  if (nuevo && tIn.modulo !== 'coin' && tOut.modulo !== 'coin') throw new Error('Con kb-ETH, FLUX o bro, el otro lado tiene que ser KDA.');
  const { cfg } = cfgDca(nuevo ? c0.dca.moduloNuevo : c0.dca.modulo);
  const rc = await dca.crearPlan(cfg, { owner: w.kda.account, publicHex: w.kda.public, secretHex: w.kda.secret,
    tokenIn: tIn.modulo, tokenOut: tOut.modulo, precIn: tIn.precision, minCuota: tIn.minCuota, simIn: de,
    deposito, cuota, periodo, slippage });
  return { ...rc, chain: cfg.chain, modulo: cfg.modulo };   // el renderer necesita la chain para sondear y el modulo para el limite
});
// Reservas del pool KDA/<token> del DCA, para proponer el precio de ahora como limite.
// El renderer manda el SIMBOLO; el modulo sale de la config, nunca de la pantalla.
// Devuelve lo que pagarias ahora por cada unidad de lo que compras, con esa cuota, y el
// valor propuesto para la casilla (redondeado a favor para que opere al precio de ahora).
ipcMain.handle('dca:pago', async (_e, { de, a, cuota } = {}) => {
  const { cfg, c } = cfgDca();
  const entregaKda = de === 'KDA';
  const tk = c.dca.tokens[entregaKda ? a : de];
  if (!tk || tk.modulo === 'coin' || (de !== 'KDA' && a !== 'KDA')) throw new Error('Ese par no esta soportado por el DCA.');
  const { rk, rt } = await dca.reservasPar(cfg, tk.modulo);
  const pago = dca.pagoActual({ rk, rt, entregaKda, cuota });
  return { pago, defecto: dca.redondeoArriba(pago) };
});
// Precio limite del plan (set-limit del contrato). 0 lo quita.
ipcMain.handle('dca:limite', async (_e, { passphrase, walletId, id, precio, modulo } = {}) => {
  const w = walletDca(walletId);
  if (!passOk(passphrase)) throw new Error('Contrasena incorrecta.');
  const { cfg } = cfgDca(modulo);
  const rl = await dca.fijarLimite(cfg, { id, precio, owner: w.kda.account, publicHex: w.kda.public, secretHex: w.kda.secret });
  return { ...rl, chain: cfg.chain };
});
ipcMain.handle('dca:recargar', async (_e, { passphrase, walletId, id, cantidad, modulo } = {}) => {
  const w = walletDca(walletId);
  if (!passOk(passphrase)) throw new Error('Contrasena incorrecta.');
  const { cfg, c } = cfgDca(modulo);
  const rr = await dca.recargar(cfg, { id, cantidad, owner: w.kda.account, publicHex: w.kda.public,
    secretHex: w.kda.secret, precisiones: precisionesDca(c) });
  return { ...rr, chain: cfg.chain };
});
ipcMain.handle('dca:accion', async (_e, { passphrase, walletId, id, que, modulo } = {}) => {
  const w = walletDca(walletId);
  if (!passOk(passphrase)) throw new Error('Contrasena incorrecta.');
  const { cfg } = cfgDca(modulo);
  const ra = await dca.accion(cfg, { id, que, owner: w.kda.account, publicHex: w.kda.public, secretHex: w.kda.secret });
  return { ...ra, chain: cfg.chain };
});

// ---- ORDENES LIMITE de KoberluSW (contrato free.ksw2) ----
// Koberlet crea y cancela; la ejecucion la dispara el vigilante de KoberluSW pagando
// su propio gas. El contrato re-comprueba precio y minimo, asi que depender de un
// vigilante ajeno no le da ningun poder sobre el dinero.
//
// El par va fijo porque el contrato solo admite dos tokens (ALLOWED-TOKENS): coin y
// kb-USDC. Se arma desde la config del DCA para no repetir el modulo del token.
function parOrdenes(c) {
  const k = c.dca.tokens.KDA, u = c.dca.tokens['kb-USDC'];
  return {
    kda: { modulo: k.modulo, precision: k.precision, simbolo: 'KDA' },
    usdc: { modulo: u.modulo, precision: u.precision, simbolo: 'kb-USDC' }
  };
}
ipcMain.handle('ord:estado', async (_e, { walletId } = {}) => {
  const { cfg, c } = cfgDca();
  const par = parOrdenes(c);
  const w = (unlocked && (unlocked.data.wallets.find(x => x.id === walletId) || active())) || null;
  const cuenta = w && w.kda ? w.kda.account : null;
  // list-open trae las ordenes de todo el mundo: se pide UNA vez y de ahi salen tanto
  // las del usuario como el libro publico, en vez de leer la cadena dos veces.
  const [todas, pausa, lim, res] = await Promise.all([
    ordenes.todas(cfg, par).catch(() => []),
    ordenes.pausado(cfg).catch(() => null),
    ordenes.limites(cfg).catch(() => null),
    ordenes.reservas(cfg, par).catch(() => null)
  ]);
  return {
    cuenta, pausado: pausa, limites: lim,
    precio: res ? res.precio : null,
    mias: cuenta ? todas.filter(o => String(o.owner) === String(cuenta)) : [],
    // El libro es publico y ANONIMO: se ensena que hay, no de quien es.
    libro: todas.map(o => ({ lado: o.lado, cantidad: o.cantidad, precio: o.precio, minimo: o.minimo, simIn: o.simIn, simOut: o.simOut })),
    web: c.dca.web
  };
});
ipcMain.handle('ord:cotizar', async (_e, { direccion, cantidad, precio, slippage } = {}) => {
  const { cfg, c } = cfgDca();
  const q = await ordenes.cotizar(cfg, { par: parOrdenes(c), direccion, cantidad, precio, slippage });
  // El renderer no necesita los modulos del token, solo el simbolo para pintarlo.
  return { ...q, tokenIn: q.tokenIn.simbolo, tokenOut: q.tokenOut.simbolo };
});
ipcMain.handle('ord:crear', async (_e, { passphrase, walletId, direccion, cantidad, precio, slippage } = {}) => {
  const w = walletDca(walletId);
  if (!passOk(passphrase)) throw new Error('Contrasena incorrecta.');
  const { cfg, c } = cfgDca();
  const r = await ordenes.crearOrden(cfg, {
    par: parOrdenes(c), direccion, cantidad, precio, slippage,
    owner: w.kda.account, publicHex: w.kda.public, secretHex: w.kda.secret
  });
  return { requestKey: r.requestKey, id: r.id, chain: cfg.chain };
});
ipcMain.handle('ord:cancelar', async (_e, { passphrase, walletId, id } = {}) => {
  const w = walletDca(walletId);
  if (!passOk(passphrase)) throw new Error('Contrasena incorrecta.');
  const { cfg } = cfgDca();
  const r = await ordenes.cancelarOrden(cfg, { id, owner: w.kda.account, publicHex: w.kda.public, secretHex: w.kda.secret });
  return { ...r, chain: cfg.chain };
});

// ---- MERCADO KADENA: cualquier token del DEX contra cualquier otro ----
// El catalogo NO esta escrito en ningun sitio: se lee de la cadena cada vez, porque
// en este DEX los pares aparecen y se secan solos. Se cachea un minuto para no
// castigar al nodo mientras el usuario teclea la cantidad.
let MERCADO_CACHE = null;
function cfgDex() {
  const c = loadConfig();
  const net = c.kda.networks.find(n => n.enabled && n.fork);
  if (!net) throw new Error('La red del fork no esta activa.');
  // La gasolinera sale de la MISMA config que usan el DCA y las ordenes limite:
  // un solo sitio donde cambiarla si algun dia cambia el modulo.
  return { node: net.node, networkId: net.networkId, chain: '2', gasolinera: (c.dca || {}).gasolinera };
}
async function mercadoDex(forzar) {
  const cfg = cfgDex();
  if (!forzar && MERCADO_CACHE && Date.now() - MERCADO_CACHE.ts < 60000) return MERCADO_CACHE;
  const m = await dex.mercado(cfg);
  MERCADO_CACHE = { ts: Date.now(), m, cfg };
  return MERCADO_CACHE;
}
ipcMain.handle('dex:tokens', async (_e, { forzar } = {}) => {
  const { m } = await mercadoDex(forzar);
  // Se manda la lista tal cual esta en la cadena, con el fondo, para que la pantalla
  // pueda avisar de los charcos. KDA va primero: es la moneda de la casa.
  return {
    kda: { modulo: 'coin', simbolo: 'KDA', fondoKda: null },
    tokens: m.tokens.map(t => ({ modulo: t.modulo, simbolo: t.simbolo, fondoKda: t.fondoKda, precioKda: t.precioKda })),
    fondoMin: dex.FONDO_MIN, impactoMax: dex.IMPACTO_MAX
  };
});
ipcMain.handle('dex:cotizar', async (_e, { de, a, cantidad, slippage } = {}) => {
  const { m, cfg } = await mercadoDex(false);
  const q = await dex.cotizar(cfg, m, de, a, cantidad, slippage);
  return {
    esperada: q.esperada, minimo: q.minimo, minimoStr: q.minimoStr, decOut: q.decOut,
    impacto: q.impacto, impactoMax: q.impactoMax, frenado: q.frenado, saltos: q.saltos,
    camino: q.camino.map(x => x === 'coin' ? 'KDA' : x.split('.').pop()),
    precioEfectivo: q.precioEfectivo, precioSpot: q.precioSpot, slippagePct: q.slippagePct,
    fondoEntrada: q.fondoEntrada
  };
});
// La cuenta al reves: «quiero recibir tanto, cuanto entrego». Solo rellena la
// casilla de la cantidad; lo que se firma sigue saliendo de `dex:cotizar`.
ipcMain.handle('dex:cuanto-entrego', async (_e, { de, a, salida } = {}) => {
  const { m, cfg } = await mercadoDex(false);
  return dex.cantidadPara(cfg, m, de, a, salida);
});
ipcMain.handle('dex:saldo', async (_e, { walletId, modulo } = {}) => {
  if (!unlocked) throw new Error('bloqueado');
  const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (!w || !w.kda) throw new Error('Esta wallet no tiene cuenta KDA.');
  const cfg = cfgDex();
  const r = await kda.local(cfg.node, cfg.networkId, cfg.chain, '(' + modulo + '.get-balance "' + w.kda.account + '")');
  // Que no exista la fila del token no es un error: es que tienes cero.
  if (r.status !== 'success') return { saldo: 0 };
  const v = r.data;
  return { saldo: Number(typeof v === 'object' && v ? (v.decimal != null ? v.decimal : v.int) : v) || 0 };
});
ipcMain.handle('dex:cambiar', async (_e, { passphrase, walletId, de, a, cantidad, slippage } = {}) => {
  if (!unlocked) throw new Error('bloqueado');
  const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (!w || !w.kda) throw new Error('Esta wallet no tiene cuenta KDA.');
  if (w.ledger) throw new Error('Con Ledger no se puede cambiar aqui: el aparato no sabe ensenar la llamada al AMM y seria firma ciega.');
  if (!passOk(passphrase)) throw new Error('Contrasena incorrecta.');
  const cfg = cfgDex();
  // El saldo se mira aqui, del lado que firma, y no solo en la pantalla: mandar mas de
  // lo que hay lo rechaza la cadena COBRANDO el gas del intento (30/09/2026).
  try {
    const rs = await kda.local(cfg.node, cfg.networkId, cfg.chain, '(' + de + '.get-balance "' + w.kda.account + '")');
    const v = rs && rs.status === 'success' ? rs.data : 0;
    const saldo = Number(typeof v === 'object' && v ? (v.decimal != null ? v.decimal : v.int) : v) || 0;
    if (Number(cantidad) > saldo) throw new Error('No tienes tanto en la chain 2: hay ' + saldo + ' y pides ' + cantidad + '.');
  } catch (e) {
    if (/No tienes tanto/.test(String(e && e.message))) throw e;
    /* si el nodo no contesta al saldo, decide la cadena, como hasta ahora */
  }
  const r = await dex.cambiar(cfg, { de, a, cantidad, slippage, cuenta: w.kda.account,
                                     publicHex: w.kda.public, secretHex: w.kda.secret });
  MERCADO_CACHE = null;               // el pool acaba de moverse: la cache ya no vale
  logHistory({ type: 'dex', wallet: w.label, chain: 2, id: r.requestKey, to: '',
               desc: `Cambio ${cantidad} ${r.camino.map(x => x === 'coin' ? 'KDA' : x.split('.').pop()).join(' \u2192 ')}` });
  return r;
});

// ---- LAUNCH: ventas directas a precio fijo ----
// La venta y el token salen del catalogo del DEFAULT; el renderer solo manda la
// clave y la cantidad. Con Ledger esta bloqueado, como todo lo que firma contrato.
function cfgLaunch(clave) {
  const c = loadConfig();
  const v = (c.launch.ventas || []).find(x => x.clave === clave);
  if (!v) throw new Error('Esa venta no existe.');
  const net = c.kda.networks.find(n => n.key === c.launch.red) || c.kda.networks.find(n => n.enabled && n.fork);
  if (!net) throw new Error('La red de la venta no esta configurada.');
  return { cfg: { node: net.node, networkId: net.networkId, chain: v.chain,
                  modulo: v.modulo, token: v.token, precision: v.precision }, v, net };
}
ipcMain.handle('launch:lista', () => {
  const c = loadConfig();
  return (c.launch.ventas || []).map(v => ({ clave: v.clave, nombre: v.nombre, simbolo: v.simbolo,
    chain: v.chain, de: v.de, web: v.web, avisos: v.avisos || [] }));
});
ipcMain.handle('launch:estado', async (_e, { clave } = {}) => {
  const { cfg, v } = cfgLaunch(clave);
  const est = await launch.estado(cfg);
  return Object.assign({}, est, { clave: v.clave, nombre: v.nombre, simbolo: v.simbolo,
                                  de: v.de, web: v.web, avisos: v.avisos || [] });
});
ipcMain.handle('launch:saldo', async (_e, { clave, walletId } = {}) => {
  if (!unlocked) throw new Error('bloqueado');
  const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (!w || !w.kda) throw new Error('Esta wallet no tiene cuenta KDA.');
  const { cfg } = cfgLaunch(clave);
  // Lo que importa aqui es el KDA EN LA CHAIN DE LA VENTA, no el total.
  const enChain = await kda.getBalance(w.kda.account, { node: cfg.node, networkId: cfg.networkId, chains: [Number(cfg.chain)] });
  const todas = await kda.getBalance(w.kda.account, { node: cfg.node, networkId: cfg.networkId });
  return { cuenta: w.kda.account, enChain: enChain.total, total: todas.total, porChain: todas.perChain };
});
ipcMain.handle('launch:comprar', async (_e, { passphrase, walletId, clave, cantidad } = {}) => {
  if (!unlocked) throw new Error('bloqueado');
  const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (!w || !w.kda) throw new Error('Esta wallet no tiene cuenta KDA.');
  if (w.ledger) throw new Error('La compra con Ledger no esta disponible: el aparato no puede mostrar la llamada al contrato y seria firma ciega.');
  if (!passOk(passphrase)) throw new Error('Contrasena incorrecta.');
  const { cfg, v } = cfgLaunch(clave);
  const r = await launch.comprar(cfg, { comprador: w.kda.account, publicHex: w.kda.public,
                                        secretHex: w.kda.secret, cantidad });
  logHistory({ type: 'launch', wallet: w.label, desc: `Compra ${r.cantidad} ${v.simbolo} por ${r.coste} KDA \u00b7 chain ${r.chain}`,
               to: '', id: r.requestKey, chain: Number(r.chain) });
  return r;
});

// ---- Cambio de token en Ethereum (Uniswap V3) ----
// El par SIEMPRE sale del catálogo del código: el renderer manda un símbolo, no direcciones.
function parEvmSwap(c, deSym, aSym) {
  const p = (c.evmSwap.pares || []).find(x => x.de === deSym && x.a === aSym);
  if (!p) throw new Error('Ese cambio no está soportado: ' + deSym + ' → ' + aSym);
  const net = c.evm.find(n => n.key === c.evmSwap.red);
  if (!net) throw new Error('La red del cambio no está configurada.');
  return { p, net };
}
ipcMain.handle('evmswap:cotizar', async (_e, { de, a, amount } = {}) => {
  const c = loadConfig(); const { p, net } = parEvmSwap(c, de, a);
  return evmswap.cotizar({ rpc: await rpcDe(net), tokenIn: p.tokenDe, tokenOut: p.tokenA, decIn: p.decDe, decOut: p.decA, amount });
});
ipcMain.handle('evmswap:enviar', async (_e, { passphrase, walletId, de, a, amount, slippage } = {}) => {
  if (!unlocked) throw new Error('bloqueado');
  const c = loadConfig(); const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (!w.eth) throw new Error('Esta wallet no tiene cuenta de Ethereum.');
  // Ledger fuera, igual que Mercado y Puente: el aparato no muestra código de contrato
  // y firmar un swap a ciegas es justo lo que no debe hacer un monedero.
  if (w.ledger) throw new Error('El cambio de tokens con Ledger no está disponible: el aparato no puede mostrar la llamada al contrato y seria firma ciega.');
  if (!passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  const { p, net } = parEvmSwap(c, de, a);
  const r = await evmswap.swap({ rpc: await rpcDe(net), secretHex: w.eth.secret, tokenIn: p.tokenDe, tokenOut: p.tokenA,
    decIn: p.decDe, decOut: p.decA, amount, slippage: Math.min(5, Math.max(0.05, Number(slippage) || 0.5)) },
    (m) => { try { _e.sender.send('evmswap:progress', m); } catch (_) {} });
  logHistory({ type: 'evm-swap', wallet: w.label, desc: `Cambio ${amount} ${de} → ${r.esperado.toFixed(4)} ${a} · Uniswap`, to: '', id: r.hash });
  return r;
});

// Textos de la espera del puente. Viajan en los dos idiomas y el renderer elige el
// suyo: el proceso principal no tiene por que saber en que idioma esta la ventana.
// Frases de la espera del rele. Lo que tranquiliza no es el reloj, es saber tres cosas: que el
// dinero ya salio y esta confirmado, que la espera es normal, y que no hay que quedarse mirando
// porque Koberlet sigue vigilando y avisa. Tiempos medidos en real: 6-7 min el 10-09-2026 y
// mas de 15 min el 13-09-2026, con la misma ruta. Por eso no se promete una cifra corta.
const NOTA_RELAY = { es: 'Kadena ya lo ha enviado y está confirmado: el dinero está en manos del relé del puente. Normalmente tarda entre 5 y 15 minutos, a veces más. No hace falta que esperes aquí: puedes cerrar esta ventana y seguir usando Koberlet, o cerrarlo del todo. Se sigue vigilando y te avisará cuando llegue.',
                     en: 'Kadena has already sent it and it is confirmed: the money is now with the bridge relayer. It usually takes 5 to 15 minutes, sometimes longer. There is no need to wait here: you can close this window and keep using Koberlet, or close it altogether. It keeps watching and will tell you when it arrives.' };
const NOTA_TARDA = { es: 'Está tardando más de lo habitual, y eso pasa a veces. Tus fondos NO se han perdido: ya salieron de Kadena y el relé los entregará. Koberlet sigue comprobándolo en segundo plano y te avisará al llegar; en el Historial verás el envío como «en camino» hasta entonces, con un botón para comprobarlo cuando quieras. No lo repitas.',
                     en: 'It is taking longer than usual, which happens sometimes. Your funds are NOT lost: they already left Kadena and the relayer will deliver them. Koberlet keeps checking in the background and will tell you when it arrives; until then the History shows it as "on its way", with a button to check whenever you like. Do not send it again.' };
const NOTA_OK = { es: 'Recibido en Ethereum. Puente completado.', en: 'Received on Ethereum. Bridge complete.' };
const NOTA_RELAY_KDA = { es: 'Ethereum ya lo ha enviado y está confirmado: el dinero está en manos del relé del puente. Normalmente tarda entre 5 y 15 minutos, a veces más. Puedes cerrar esta ventana o Koberlet entero: se sigue vigilando y te avisará cuando llegue a Kadena.',
                         en: 'Ethereum has already sent it and it is confirmed: the money is now with the bridge relayer. It usually takes 5 to 15 minutes, sometimes longer. You can close this window or Koberlet altogether: it keeps watching and will tell you when it arrives on Kadena.' };
const NOTA_TARDA_KDA = { es: 'Está tardando más de lo habitual. Tus fondos NO se han perdido: ya salieron de Ethereum y el relé los entregará en Kadena. Koberlet sigue comprobándolo y te avisará; en el Historial lo verás como «en camino» con un botón para comprobarlo. No lo repitas.',
                         en: 'It is taking longer than usual. Your funds are NOT lost: they already left Ethereum and the relayer will deliver them on Kadena. Koberlet keeps checking and will tell you; the History shows it as "on its way" with a button to check. Do not send it again.' };
const NOTA_OK_KDA = { es: 'Recibido en Kadena. Puente completado.', en: 'Received on Kadena. Bridge complete.' };

// ---- VIGILANTE DEL PUENTE ----
// Un envio por el puente NO termina cuando Koberlet lo firma: termina cuando el rele lo entrega
// en la otra orilla, y eso lo hace otro, a su ritmo. Antes se esperaba 6 minutos mirando el
// saldo y, si no llegaba, el historial decia "pendiente relayer" para siempre aunque llegara a
// los 7. Ahora cada envio guarda su messageId y se le pregunta al mailbox de destino
// `delivered(id)`, que es la respuesta de la propia cadena, no una deduccion por saldos.
const PUENTE_VIGILA_MS = 30 * 1000;          // cada cuanto se repasan los pendientes
const PUENTE_OLVIDA_MS = 3 * 24 * 3600 * 1000; // pasados 3 dias se deja de preguntar solo (el boton manual sigue)
let puenteTimer = null, puenteOcupado = false;
function puentesPendientes() { return loadHistory().filter(h => h.type === 'bridge' && h.estado === 'pendiente' && h.msgId); }
// true = entregado, false = aun no, null = no se pudo preguntar (no se cambia nada)
async function comprobarPuente(h) {
  const b = loadConfig().bridge;
  if (h.dir === 'kda2evm') return bridge.entregadoEnEvm({ rpc: await rpcEvmPuente(loadConfig()), mailbox: b.evm.mailbox, messageId: h.msgId });
  if (h.dir === 'evm2kda') return bridge.entregadoEnKadena({ node: b.kda.node, networkId: b.kda.networkId, chain: b.kda.chain, messageId: h.msgId });
  return null;
}
function marcarEntregado(h) {
  updateHistory(h.id, { estado: 'entregado', entregadoTs: Date.now(), desc: String(h.desc || '').replace(/ \((pendiente relayer|en camino)\)$/, '') + ' (recibido)' });
  for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send('bridge:entregado', { id: h.id, dir: h.dir, amount: h.amount, symbol: h.symbol, to: h.to }); } catch (_) {} }
}
async function repasarPuentes() {
  if (puenteOcupado) return; puenteOcupado = true;
  try {
    const pend = puentesPendientes();
    for (const h of pend) {
      if (Date.now() - h.ts > PUENTE_OLVIDA_MS) continue;
      const r = await comprobarPuente(h).catch(() => null);
      if (r === true) marcarEntregado(h);
    }
    // sin pendientes vivos, el reloj se para solo; se rearma al hacer un envio nuevo
    if (!puentesPendientes().some(h => Date.now() - h.ts <= PUENTE_OLVIDA_MS) && puenteTimer) { clearInterval(puenteTimer); puenteTimer = null; }
  } finally { puenteOcupado = false; }
}
function armarVigilantePuente() {
  if (!puentesPendientes().length) return;
  if (!puenteTimer) puenteTimer = setInterval(() => { repasarPuentes(); }, PUENTE_VIGILA_MS);
  repasarPuentes();
}
// Entradas de versiones anteriores que se quedaron en "(pendiente relayer)" sin messageId: se
// recupera el id de la cadena (requestKey → /poll, hash → recibo) y pasan a vigilarse como las
// nuevas. Se hace una vez por arranque; lo que no se pueda recuperar se queda como estaba.
async function migrarPuentesViejos() {
  const viejas = loadHistory().filter(h => h.type === 'bridge' && !h.estado && / \(pendiente relayer\)$/.test(String(h.desc || '')) && h.id);
  if (!viejas.length) return;
  const c = loadConfig(); const b = c.bridge;
  for (const h of viejas) {
    const m = String(h.desc).match(/^Puente (\S+) (\S+) · (Kadena → Ethereum|Ethereum → Kadena)/);
    if (!m) continue;
    const dir = m[3] === 'Kadena → Ethereum' ? 'kda2evm' : 'evm2kda';
    const msgId = dir === 'kda2evm'
      ? await bridge.messageIdDeRequestKey({ node: b.kda.node, networkId: b.kda.networkId, chain: b.kda.chain, requestKey: h.id })
      : await bridge.messageIdDeTxHash({ rpc: await rpcEvmPuente(), txHash: h.id });
    if (!msgId) continue;
    updateHistory(h.id, { dir, amount: m[1], symbol: m[2], msgId, estado: 'pendiente', desc: String(h.desc).replace(/ \(pendiente relayer\)$/, ' (en camino)') });
  }
}
// Comprobar UNO a mano (boton del historial). Devuelve el estado que diga la cadena ahora mismo.
ipcMain.handle('bridge:comprobar', async (_e, { id }) => {
  const h = loadHistory().find(x => x.id === id && x.type === 'bridge');
  if (!h) throw new Error('No encuentro ese envío en el historial.');
  if (h.estado === 'entregado') return { estado: 'entregado' };
  if (!h.msgId) return { estado: 'desconocido' }; // envios de versiones anteriores, sin messageId guardado
  const r = await comprobarPuente(h);
  if (r === true) { marcarEntregado(h); return { estado: 'entregado' }; }
  if (r === false) return { estado: 'pendiente' };
  throw new Error('No se ha podido preguntar al nodo de destino. Prueba en un momento.');
});


// ===================== WALLETCONNECT (dApps de fuera) =====================
//
// Koberlet como firmador de paginas web: la dApp manda un comando y aqui se decide.
// Tres reglas que NO se tocan:
//   1. de aqui no sale una firma que el usuario no haya visto desglosada;
//   2. solo se firma con claves de ESTA boveda, y hay que reescribir la contrasena,
//      como en cualquier otro envio;
//   3. el nombre y la direccion que enseña la dApp los declara ella misma: son una
//      pista, no una prueba. Por eso existe la lista de sitios de confianza, y por eso
//      lo que manda es el desglose del comando, no quien dice ser quien lo pide.
//
// El `projectId` va en el codigo y no en la config del usuario (modelo Alex #4): no es
// un secreto -viaja en el cliente de todos los monederos- pero tampoco es algo que el
// renderer deba poder cambiar para mandar el trafico a otro sitio.
const WC_PROJECT_ID = 'b0e3e11cc9ca4e31921e2ff7228a0f44';

// Peticiones de firma a la espera de que una persona diga que si. id -> peticion.
const wcPendientes = new Map();
// Conexiones anteriores de la misma web, por propuesta: lo unico que se deja cerrar
// al aprobar (issue #7). id de propuesta -> [topic].
const wcPrevias = new Map();
const wcNs = require('./lib/wc-namespaces');
const wcMias = () => ((unlocked && unlocked.data.wallets) || []).filter((w) => w.kda).map((w) => String(w.kda.public).toLowerCase());

function wcAvisar(canal, datos) {
  for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send(canal, datos); } catch (_) {} }
}

// Desmenuza el comando para que la ventana pueda enseñarlo. Si algo no se entiende se
// dice que no se entiende: NUNCA se adorna un comando ilegible con un resumen bonito,
// que es justo como se cuela una firma que nadie ha leido de verdad.
function wcExplicar(cmdStr, claves) {
  const compartidas = new Set((claves || []).map((k) => String(k).toLowerCase()));
  try {
    const j = JSON.parse(cmdStr);
    const exec = (j.payload && j.payload.exec) || {};
    const cont = (j.payload && j.payload.cont) || null;
    const mias = new Set(((unlocked && unlocked.data.wallets) || [])
      .filter((w) => w.kda).map((w) => String(w.kda.public).toLowerCase()));
    const firmantes = (j.signers || []).map((s) => {
      const pub = String(s.pubKey || '');
      const w = ((unlocked && unlocked.data.wallets) || []).find((x) => x.kda && String(x.kda.public).toLowerCase() === pub.toLowerCase());
      return {
        pubKey: pub,
        // De quien es la clave, para que se vea CON QUE cartera se firma.
        cartera: w ? String(w.label || '') : '',
        mia: mias.has(pub.toLowerCase()),
        // ¿Se compartio esta cuenta con la web al conectar? (aviso de Alex, hallazgo 3a)
        compartida: compartidas.has(pub.toLowerCase()),
        // Sin clist = firma sin limites (ver `firmaSinLimite`).
        sinLimite: !Array.isArray(s.clist) || !s.clist.length,
        permisos: (s.clist || []).map((c) => ({ nombre: String(c.name || ''), args: c.args || [] }))
      };
    });
    const meta = j.meta || {};
    return {
      legible: true,
      red: String(j.networkId || ''),
      chain: String((j.meta && j.meta.chainId) || ''),
      pagaGas: String((j.meta && j.meta.sender) || ''),
      gasLimite: (j.meta && j.meta.gasLimit) || 0,
      gasPrecio: (j.meta && j.meta.gasPrice) || 0,
      // Coste maximo del gas, en KDA, ya calculado: que cada uno multiplique en su
      // cabeza dos numeros raros es como no decirselo.
      gasMax: Number(((j.meta && j.meta.gasLimit) || 0) * ((j.meta && j.meta.gasPrice) || 0)),
      codigo: String(exec.code || (cont ? 'continuación de un pacto (' + cont.pactId + ')' : '')),
      datos: exec.data || (cont && cont.data) || {},
      // Lo que tambien se firma y antes no se enseñaba (aviso de Alex, hallazgo 1).
      ttl: Number(meta.ttl) || 0,
      creado: Number(meta.creationTime) || 0,
      nonce: String(j.nonce || ''),
      firmantes,
      sinLimite: firmantes.some((f) => f.mia && f.sinLimite)
    };
  } catch (e) {
    return { legible: false, error: String(e.message || e), crudo: String(cmdStr).slice(0, 2000) };
  }
}

// Arranca el transporte. Se llama solo al desbloquear la boveda: sin boveda abierta no
// hay nada que firmar, y tener el socket abierto de mas es superficie para nada.
let wcArrancado = false;
async function wcArrancar() {
  if (wcArrancado) return;
  await walletconnect.arrancar({
    projectId: WC_PROJECT_ID,
    alProponer: (p) => { wcPrevias.set(String(p.id), p.previas || []); wcAvisar('wc:propuesta', p); },
    alPedirFirma: async (f) => {
      // Lo que no cabe en lo que se aprobo al conectar (otra red, una cuenta que no se
      // compartio) ni se enseña: se contesta que no y se avisa de por que.
      for (const c of f.comandos) {
        const motivo = wcNs.motivoFueraDeSesion(String(c.cmd || ''), walletconnect.sesionViva(f.topic), wcMias());
        if (motivo) {
          try { await walletconnect.fallar(f.topic, f.id, 'Koberlet no firma: ' + motivo); } catch (_) {}
          wcAvisar('wc:rechazada', { nombre: f.nombre, url: f.url, motivo });
          return;
        }
      }
      // Se guarda entera aqui; a la ventana va lo explicado, no el comando crudo.
      wcPendientes.set(String(f.id), f);
      wcAvisar('wc:firma', {
        id: f.id, topic: f.topic, nombre: f.nombre, url: f.url,
        llegada: f.llegada, verificacion: f.verificacion,
        comandos: f.comandos.map((c) => wcExplicar(c.cmd, f.claves))
      });
    },
    // La web cerro la conexion (o se recargo y la cerro al irse): sus peticiones
    // pendientes ya no las espera nadie. Se tiran y la ventana cierra la suya (issue #7).
    alCerrar: (topic) => {
      for (const [k, f] of wcPendientes) if (f.topic === topic) wcPendientes.delete(k);
      wcAvisar('wc:cerrada', { topic });
    },
    alCaducar: (id) => {
      if (wcPendientes.delete(String(id))) wcAvisar('wc:caducada', { id });
    }
  });
  wcArrancado = true;
}

ipcMain.handle('wc:estado', async () => {
  if (!unlocked) throw new Error('bloqueado');
  await wcArrancar();
  return { arrancado: wcArrancado, sesiones: walletconnect.sesiones() };
});

ipcMain.handle('wc:emparejar', async (_e, { uri }) => {
  if (!unlocked) throw new Error('bloqueado');
  await wcArrancar();
  await walletconnect.emparejar(uri);
  return { ok: true };
});

// Aprobar una sesion NO firma nada: solo enseña que cuentas hay. Aun asi se limita a
// las wallets visibles con cuenta KDA, para no regalar de golpe las que el usuario
// tiene escondidas de la lista.
ipcMain.handle('wc:aprobar-sesion', async (_e, { id, walletId, cerrarPrevias }) => {
  if (!unlocked) throw new Error('bloqueado');
  const conKda = shownWallets().filter((w) => w.kda && w.kda.public);
  if (!conKda.length) throw new Error('No hay ninguna cuenta KDA que ofrecer.');
  // Se comparte SOLO la cuenta elegida (aviso de Alex, hallazgo 3c): la pantalla dice
  // «Conectar con esta cuenta» y se mandaban todas las visibles. Ademas, con una sola,
  // la web no puede quedarse con otra (play.smartpacts.io hace `accounts[0]`).
  const elegida = conKda.find((w) => w.id === walletId) || conKda[0];
  await walletconnect.aprobarSesion(id, [elegida.kda.public]);
  // Las conexiones anteriores de la misma web, si el dueño lo marco (issue #7). Solo
  // las que se apuntaron al llegar la propuesta: la ventana no elige que se cierra.
  const previas = wcPrevias.get(String(id)) || [];
  wcPrevias.delete(String(id));
  if (cerrarPrevias === true) for (const topic of previas) await walletconnect.desconectar(topic);
  return { sesiones: walletconnect.sesiones() };
});

ipcMain.handle('wc:rechazar-sesion', async (_e, { id }) => {
  if (!unlocked) throw new Error('bloqueado');
  wcPrevias.delete(String(id));
  await walletconnect.rechazarSesion(id);
  return { ok: true };
});

ipcMain.handle('wc:desconectar', async (_e, { topic }) => {
  if (!unlocked) throw new Error('bloqueado');
  await walletconnect.desconectar(topic);
  return { sesiones: walletconnect.sesiones() };
});

ipcMain.handle('wc:rechazar-firma', async (_e, { id }) => {
  const f = wcPendientes.get(String(id));
  if (!f) throw new Error('Esa petición ya no está.');
  wcPendientes.delete(String(id));
  await walletconnect.fallar(f.topic, f.id, 'rechazado en el monedero');
  return { ok: true };
});

// FIRMAR. Aqui es donde se gana o se pierde la partida, asi que va despacio:
//   - contrasena de la boveda otra vez, como en cualquier envio;
//   - cada comando se firma con la clave que la dApp pide, y esa clave tiene que ser
//     de una wallet de esta boveda; si pide una que no tenemos, se dice y no se firma;
//   - una wallet de Ledger no puede firmar por aqui: su clave no esta en la boveda.
/**
 * ¿Pide la web una firma SIN LIMITES con alguna clave de esta boveda?
 *
 * Una firma sin clist vale para cualquier capability no gestionada o `enforce-guard`
 * directo de cualquier modulo, no solo para lo que dice el codigo (aviso privado de
 * Alex, GHSA-wj7g-5v28-pj92, hallazgo 1). Se bloquea AQUI, en main, y no solo en la
 * pantalla: solo se firma si el dueño marco a mano que lo entiende.
 */
function firmaSinLimite(cmdStr) {
  let j;
  try { j = JSON.parse(cmdStr); } catch (_) { return false; }
  const mias = new Set(unlocked.data.wallets.filter((w) => w.kda).map((w) => String(w.kda.public).toLowerCase()));
  return (j.signers || []).some((s) => mias.has(String(s.pubKey || '').toLowerCase())
    && (!Array.isArray(s.clist) || !s.clist.length));
}

ipcMain.handle('wc:firmar', async (_e, { id, passphrase, aceptaSinLimite }) => {
  if (!unlocked) throw new Error('bloqueado');
  const f = wcPendientes.get(String(id));
  if (!f) throw new Error('Esa petición ya no está.');
  if (!passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  // La conexion tiene que seguir viva: si la web la cerro, la respuesta no la espera nadie.
  const sesion = walletconnect.sesionViva(f.topic);
  if (!sesion) { wcPendientes.delete(String(id)); throw new Error('WC_SESION_CERRADA'); }
  // Otra vez aqui, no solo al llegar: nada se firma fuera de lo aprobado al conectar.
  for (const c of (f.comandos || [])) {
    const motivo = wcNs.motivoFueraDeSesion(String(c.cmd || ''), sesion, wcMias());
    if (motivo) throw new Error('Koberlet no firma esto: ' + motivo + '.');
  }
  const compartidas = wcNs.clavesDeSesion(sesion);
  if (aceptaSinLimite !== true && (f.comandos || []).some((c) => firmaSinLimite(String(c.cmd || '')))) {
    throw new Error('WC_SIN_LIMITE');
  }

  // kadena_sign_v1: el comando lo monto el monedero (lib/wc-comando.js) y su PRIMER
  // firmante es la cuenta de la sesion; los demas son `extraSigners` que firman en otra
  // parte. Se firma solo el nuestro y se contesta con la forma de sign_v1 (`body`).
  if (f.metodo === 'kadena_sign_v1') {
    const cmdStr = String((f.comandos[0] || {}).cmd || '');
    const j = JSON.parse(cmdStr);
    const pub = String(((j.signers || [])[0] || {}).pubKey || '').toLowerCase();
    const w = unlocked.data.wallets.find((x) => x.kda && String(x.kda.public).toLowerCase() === pub);
    if (!w) throw new Error('La página pide firmar con una clave que no está en esta bóveda.');
    if (!compartidas.includes(pub)) throw new Error('Koberlet no firma esto: pide firmar con una cuenta que no se compartió con esta web.');
    if (w.ledger) throw new Error('Esa cuenta es de un Ledger: firmar desde una web con Ledger llegará más adelante.');
    const r = await kda.firmarCmd(cmdStr, w.kda.secret);
    wcPendientes.delete(String(id));
    await walletconnect.responder(f.topic, f.id, respuestaFirmada('kadena_sign_v1', [{ cmd: cmdStr, hash: r.hash, sig: r.sig, pubKey: pub }]));
    logHistory({ type: 'wc-firma', wallet: w.label, desc: 'Firma para ' + f.nombre + ' (' + f.url + ')', to: f.url, id: String(f.id) });
    return { ok: true };
  }

  const respuestas = [];
  for (const c of f.comandos) {
    const cmdStr = String(c.cmd || '');
    let j;
    try { j = JSON.parse(cmdStr); } catch (_) { throw new Error('La página manda un comando que no se entiende; no se firma.'); }
    // A quien hay que firmarle: lo dice el propio comando en sus `signers`.
    const pedidas = (j.signers || []).map((s) => String(s.pubKey || '').toLowerCase()).filter(Boolean);
    if (!pedidas.length) throw new Error('La página no dice con qué clave hay que firmar; no se firma.');
    const sigs = [];
    let hash = null;
    for (const pub of pedidas) {
      const w = unlocked.data.wallets.find((x) => x.kda && String(x.kda.public).toLowerCase() === pub);
      if (!w) throw new Error('La página pide firmar con una clave que no está en esta bóveda.');
      if (!compartidas.includes(pub)) throw new Error('Koberlet no firma esto: pide firmar con una cuenta que no se compartió con esta web.');
      if (w.ledger) throw new Error('Esa cuenta es de un Ledger: firmar desde una web con Ledger llegará más adelante.');
      const r = await kda.firmarCmd(cmdStr, w.kda.secret);
      sigs.push({ pubKey: pub, sig: r.sig });
      hash = r.hash;
    }
    respuestas.push({
      commandSigData: { cmd: cmdStr, sigs },
      outcome: { result: 'success', hash }
    });
  }

  wcPendientes.delete(String(id));
  await walletconnect.responder(f.topic, f.id, { responses: respuestas });
  logHistory({ type: 'wc-firma', wallet: '-', desc: 'Firma para ' + f.nombre + ' (' + f.url + ')', to: f.url, id: String(f.id) });
  return { ok: true };
});

ipcMain.handle('send:kda-xchain', async (_e, { passphrase, walletId, kdaNet, sourceChain, targetChain, to, amount }) => {
  if (!unlocked) throw new Error('bloqueado');
  const c = loadConfig(); const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (w.ledger) throw new Error('Los envíos entre chains con Ledger llegarán más adelante. De momento usa la misma chain de origen y destino.');
  if (!passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  const net = c.kda.networks.find(n => n.key === kdaNet) || c.kda.networks.find(n => n.enabled) || c.kda.networks[0];
  if (!w.kda) throw new Error('Esta wallet no tiene cuenta KDA.');
  // Gas de la redención en destino: lo paga el propio remitente. Hasta la 2.10.0 había
  // una excepción para la devnet, donde lo pagaba una cuenta de desarrollo; al quitar la
  // devnet ya no queda más pagador que el usuario, en todas las redes.
  const gasPayer = { account: w.kda.account, secretHex: w.kda.secret, publicHex: w.kda.public };
  const r = await kda.transferCrossChain({
    node: net.node, networkId: net.networkId, sourceChain, targetChain,
    from: w.kda.account, to, amount, secretHex: w.kda.secret, publicHex: w.kda.public, gasPayer,
    onProgress: (m) => { try { _e.sender.send('xchain:progress', m); } catch (_) {} }
  });
  logHistory({ type: 'send-kda-xchain', wallet: w.label, desc: `Cross-chain ${amount} KDA · chain ${sourceChain}→${targetChain} · ${net.name}`, to, id: r.pactId });
  return r;
});

// Envío inteligente: junta saldo de varias chains en la de destino si una sola no llega.
ipcMain.handle('send:kda-smart', async (_e, { passphrase, walletId, kdaNet, targetChain, to, amount }) => {
  if (!unlocked) throw new Error('bloqueado');
  const c = loadConfig(); const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (w.ledger) throw new Error('El barrido multi-chain con Ledger llegará más adelante. Envía desde una chain con saldo suficiente.');
  if (!passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  const net = c.kda.networks.find(n => n.key === kdaNet) || c.kda.networks.find(n => n.enabled) || c.kda.networks[0];
  if (!w.kda) throw new Error('Esta wallet no tiene cuenta KDA.');
  // El gas de las redenciones cross-chain lo paga el propio remitente (ver send:kda-xchain).
  const gasPayer = { account: w.kda.account, secretHex: w.kda.secret, publicHex: w.kda.public };
  const r = await kda.sendSmart({
    node: net.node, networkId: net.networkId, targetChain, from: w.kda.account, to, amount,
    secretHex: w.kda.secret, publicHex: w.kda.public, gasPayer,
    onProgress: (m) => { try { _e.sender.send('xchain:progress', m); } catch (_) {} }
  });
  logHistory({ type: 'send-kda-smart', wallet: w.label, desc: `Envío ${amount} KDA (barrido multi-chain) → chain ${targetChain} · ${net.name}`, to, id: r.requestKey });
  return r;
});
ipcMain.handle('send:evm', async (_e, { passphrase, walletId, network, token, to, amount }) => {
  if (!unlocked) throw new Error('bloqueado');
  const c = loadConfig(); const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (!w.ledger && !passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  if (!w.eth) throw new Error('Esta wallet no tiene cuenta EVM.');
  const n = c.evm.find(x => x.key === network); if (!n) throw new Error('Red no válida.');
  const nativo = !token || token === n.symbol;
  // El nodo se elige ANTES de firmar y con el chainId ya comprobado: si el configurado no
  // sirve se usa una reserva, pero nunca una que sirva otra cadena.
  const rpcEnvio = await rpcDe(n);
  const r = w.ledger
    ? (nativo ? await ledger().sendNative({ index: w.hwIndex, rpc: rpcEnvio, to, amount })
              : await ledger().sendToken({ index: w.hwIndex, rpc: rpcEnvio, token, to, amount }))
    : (nativo ? await eth.sendNative({ rpc: rpcEnvio, secretHex: w.eth.secret, to, amount })
              : await eth.sendToken({ rpc: rpcEnvio, secretHex: w.eth.secret, token, to, amount }));
  logHistory({ type: 'send-evm', wallet: w.label, desc: `Envío ${amount} ${nativo ? n.symbol : 'token'} · ${n.name}`, to, id: r.hash });
  return r;
});

// ---- Tron: envío en dos pasos ----
// 1) tron:preparar construye y simula el envío (lib/tron.js) y dice lo que va a quemar en TRX,
//    para enseñarlo ANTES de pedir la contraseña: en Tron el coste no es obvio (un envío de
//    USDT puede quemar 15-30 TRX si no tienes energía) y nadie debería enterarse después.
// 2) send:tron lo vuelve a construir en el momento de firmar. No se reutiliza lo del paso 1
//    porque la transacción lleva una referencia de bloque que Tron solo acepta 60 s, y nadie
//    escribe la contraseña con un cronómetro delante. Si el coste ha subido más de la cuenta
//    desde lo que se enseñó, no se firma: se vuelve a enseñar.
async function tronPreparar(walletId, token, to, amount) {
  const c = loadConfig(); const w = walletById(walletId);
  if (!w || !w.tron) throw new Error('Esta wallet no tiene cuenta de Tron.');
  const tk = token ? c.tron.tokens.find(x => x.address === token) : null;
  if (token && !tk) throw new Error('Token de Tron no soportado.');
  const pide = { from: w.tron.address, to: String(to || '').trim(), amount: String(amount), token: tk ? tk.address : null, decimals: tk ? tk.decimals : 6 };
  const p = await tron.preparar(pide, c.tron);
  return { c, w, pide, p };
}
ipcMain.handle('tron:preparar', async (_e, { walletId, token, to, amount }) => {
  if (!unlocked) throw new Error('bloqueado');
  const { p } = await tronPreparar(walletId, token, to, amount);
  return { resumen: p.resumen, coste: p.coste };
});
ipcMain.handle('send:tron', async (_e, { passphrase, walletId, token, to, amount, costeVisto }) => {
  if (!unlocked) throw new Error('bloqueado');
  if (!passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  const { c, w, pide, p } = await tronPreparar(walletId, token, to, amount);
  const visto = Number(costeVisto) || 0;
  if (p.coste.trx > visto * 1.25 + 0.5) throw new Error(`El coste ha subido desde que lo viste (${p.coste.trx} TRX en vez de ${visto}). Vuelve a pulsar Enviar para verlo.`);
  tron.comprobar(p.raw, pide);
  const txID = await tron.emitir(p.raw, w.tron.secret, c.tron);
  logHistory({ type: 'send-tron', wallet: w.label, desc: `Envío ${p.resumen.cantidad} ${p.resumen.simbolo} · Tron`, to: pide.to, id: txID });
  const r = await tron.esperar(txID, c.tron);
  return { hash: txID, ...r };
});

// ---- USDT de Tron → KDA (lib/tron2kda.js) ----
// Tres wallets del usuario: la de Tron (origen), una de Ethereum (paso intermedio, firma
// Koberlet) y una de Kadena (destino). Las operaciones se guardan en un fichero plano (no
// lleva secretos: direcciones, hashes y en qué paso van) para poder reanudarlas.
const T2K = () => path.join(app.getPath('userData'), 'tron2kda.json');
const t2kLeer = () => { try { return JSON.parse(fs.readFileSync(T2K(), 'utf8')); } catch (_) { return []; } };
function t2kGuardar(op) {
  const l = t2kLeer(); const i = l.findIndex(x => x.id === op.id);
  if (i < 0) l.unshift(op); else l[i] = op;
  fs.writeFileSync(T2K(), JSON.stringify(l.slice(0, 50), null, 2));
}
// OJO: lib/dex.js quiere el deslizamiento en TANTO POR UNO (0,01 = 1 %). Con un 1 a secas el
// minimo garantizado salia 0 KDA: sin proteccion ninguna. Pillado en la cotizacion real del 11-11.
const T2K_SLIP = 0.01;
const _t2kEnMarcha = new Set();   // una operación no se avanza dos veces a la vez
function t2kAviso(op, fase) {
  for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send('t2k:estado', { op, fase: fase || null, donde: tron2kda.dondeEsta(op) }); } catch (_) {} }
}
function t2kWallets({ tronWalletId, ethWalletId, kdaWalletId }) {
  const wt = walletById(tronWalletId), we = walletById(ethWalletId), wk = walletById(kdaWalletId);
  if (!wt || !wt.tron) throw new Error('Elige tu wallet de Tron.');
  if (!we || !we.eth) throw new Error('Elige una wallet de Ethereum para el paso intermedio.');
  if (!wk || !wk.kda) throw new Error('Elige la wallet de Kadena que recibirá el KDA.');
  // Los pasos 2 a 4 los firma Koberlet solo, sin aparato que enseñe nada: con Ledger no.
  if (we.ledger || wk.ledger) throw new Error('Para traer USDT de Tron, las wallets de Ethereum y de Kadena no pueden ser de Ledger: Koberlet tiene que firmar varios pasos seguidos.');
  return { wt, we, wk };
}
async function t2kDeps({ wt, we, wk }) {
  const c = loadConfig();
  const net = c.evm.find(n => n.key === 'eth');
  const par = c.evmSwap.pares.find(p => p.de === 'USDT' && p.a === 'USDC');
  const ruta = c.bridge.routes.find(r => r.symbol === 'USDC');
  const b = c.bridge;
  const kbUsdc = bridge.NS + '.kb-USDC';
  const erc = ['function balanceOf(address) view returns (uint256)'];
  const conEth = async (fn) => { const pr = nodo.proveedor(await rpcDe(net), { staticNetwork: true }); try { return await fn(pr); } finally { try { pr.destroy(); } catch (_) {} } };
  const saldoTok = (tok) => (addr) => conEth(pr => new ethers.Contract(tok, erc, pr).balanceOf(addr));
  return {
    tronCfg: c.tron, tronSecret: wt.tron.secret,
    guardar: async (op) => t2kGuardar(op), aviso: t2kAviso,
    espera: { cada: 15000, tope: 30 * 60000 }, esperaPuente: { cada: 15000, tope: 45 * 60000 },
    precioGasEth: () => conEth(async pr => (await pr.getFeeData()).gasPrice || 1000000000n),
    saldoEth: (addr) => conEth(pr => pr.getBalance(addr)),
    saldoUsdtEth: saldoTok(par.tokenDe), saldoUsdcEth: saldoTok(par.tokenA),
    cotizarUniswap: async (x) => evmswap.cotizar({ rpc: await rpcDe(net), tokenIn: par.tokenDe, tokenOut: par.tokenA, decIn: 6, decOut: 6, amount: x }),
    cambiarUsdtUsdc: async (x) => {
      const r = await evmswap.swap({ rpc: await rpcDe(net), secretHex: we.eth.secret, tokenIn: par.tokenDe, tokenOut: par.tokenA, decIn: 6, decOut: 6, amount: x, slippage: 0.5 });
      logHistory({ type: 'evm-swap', wallet: we.label, desc: `Tron → KDA: cambio ${x} USDT → USDC · Uniswap`, to: '', id: r.hash });
      return r;
    },
    enviarPuente: async (x) => {
      const r = await bridge.sendEvm2Kda({ rpc: await rpcEvmPuente(), secretHex: we.eth.secret, router: ruta.evmRouter, token: ruta.evmToken, kadenaAccount: wk.kda.account, amount: x, decimals: ruta.decimals, kadenaDomain: b.kda.domain, kadenaChain: b.kda.chain });
      if (r.receiptOk === false) throw new Error('El envío por el puente falló en Ethereum (' + r.txHash + '). Tu USDC sigue en tu wallet de Ethereum.');
      logHistory({ type: 'bridge', dir: 'evm2kda', wallet: we.label, amount: x, symbol: 'USDC', msgId: r.messageId || null, desc: `Tron → KDA: puente ${x} USDC · Ethereum → Kadena`, to: wk.kda.account, id: r.txHash });
      return r;
    },
    saldoKbUsdc: async (cuenta) => {
      const v = (await bridge.getKadenaBalances({ node: b.kda.node, networkId: b.kda.networkId, chain: b.kda.chain, routes: [ruta], account: cuenta }))[0].balance;
      if (v === null || v === undefined) throw new Error('no se pudo leer el saldo kb-USDC');
      return v;
    },
    cotizarMercatus: async (x) => { const { m, cfg } = await mercadoDex(false); const q = await dex.cotizar(cfg, m, kbUsdc, 'coin', x, T2K_SLIP); return { esperada: q.esperada, minimo: q.minimo, impacto: q.impacto, frenado: q.frenado }; },
    cambiarMercatus: async (x) => {
      const r = await dex.cambiar(cfgDex(), { de: kbUsdc, a: 'coin', cantidad: x, slippage: T2K_SLIP, cuenta: wk.kda.account, publicHex: wk.kda.public, secretHex: wk.kda.secret });
      MERCADO_CACHE = null;
      logHistory({ type: 'dex', wallet: wk.label, chain: 2, id: r.requestKey, to: '', desc: `Tron → KDA: cambio ${x} kb-USDC → KDA · Mercatus` });
      return r;
    },
    esperarKadena: async (rk) => {
      const cfg = cfgDex();
      const res = await kda.pollResult({ node: cfg.node, networkId: cfg.networkId, chain: cfg.chain, requestKey: rk, tries: 40, delayMs: 3000 });
      if (!res || !res.result) return { ok: false, motivo: 'sin respuesta de Kadena todavía' };
      if (res.result.status !== 'success') return { ok: false, motivo: String((res.result.error && res.result.error.message) || 'fallo').slice(0, 160) };
      return { ok: true };
    }
  };
}
// Avanza en segundo plano: la pantalla se entera por 't2k:estado'. Puede durar 20-40 min
// (LayerZero + relé del puente) y nadie debe quedarse mirando una ventana bloqueada.
function t2kLanzar(op, ws) {
  if (_t2kEnMarcha.has(op.id)) return;
  _t2kEnMarcha.add(op.id);
  (async () => {
    try {
      const deps = await t2kDeps(ws);
      const r = await tron2kda.avanzar(op, deps);
      t2kAviso(op, r.pendiente ? 'pendiente_' + r.motivo : (r.hecho ? 'hecho' : null));
    } catch (e) { t2kAviso({ ...op, error: motivo(e) }, 'error'); }
    finally { _t2kEnMarcha.delete(op.id); }
  })();
}
ipcMain.handle('t2k:cotizar', async (_e, a = {}) => {
  if (!unlocked) throw new Error('bloqueado');
  const ws = t2kWallets(a);
  const deps = await t2kDeps(ws);
  return tron2kda.cotizar({ cantidad: a.cantidad, tronAddr: ws.wt.tron.address, ethAddr: ws.we.eth.address, kdaCuenta: ws.wk.kda.account }, deps);
});
ipcMain.handle('t2k:iniciar', async (_e, a = {}) => {
  if (!unlocked) throw new Error('bloqueado');
  if (!passOk(a.passphrase)) throw new Error('Contraseña incorrecta.');
  const ws = t2kWallets(a);
  if (t2kLeer().some(o => o.estado !== 'hecho' && !o.cerrada && o.tronAddr === ws.wt.tron.address)) throw new Error('Ya hay una operación de Tron a KDA a medias con esta wallet. Termínala primero.');
  // Se recotiza al firmar: lo que se ejecuta sale de números de ahora, no de hace un rato.
  const deps = await t2kDeps(ws);
  const q = await tron2kda.cotizar({ cantidad: a.cantidad, tronAddr: ws.wt.tron.address, ethAddr: ws.we.eth.address, kdaCuenta: ws.wk.kda.account }, deps);
  if (q.frenado) throw new Error('Mercatus está demasiado fino para esa cantidad ahora mismo (impacto ' + Number(q.impacto).toFixed(1) + '%). Prueba con menos.');
  if (q.faltaTrx) throw new Error(`Te faltan TRX en tu wallet de Tron: el paso de Tron gastará unos ${q.trxEstimados} TRX y tienes ${q.trxDisponible}.`);
  const op = tron2kda.crear(q, { tron: ws.wt.id, eth: ws.we.id, kda: ws.wk.id });
  t2kGuardar(op);
  logHistory({ type: 'tron2kda', wallet: ws.wt.label, desc: `Tron → KDA: ${q.cantidad} USDT (≈ ${Number(q.kdaEsperado).toFixed(2)} KDA)`, to: ws.wk.kda.account, id: op.id });
  t2kLanzar(op, ws);
  return { id: op.id };
});
ipcMain.handle('t2k:lista', () => t2kLeer().slice(0, 10).map(op => ({ ...op, donde: tron2kda.dondeEsta(op), enMarcha: _t2kEnMarcha.has(op.id) })));
ipcMain.handle('t2k:continuar', async (_e, { passphrase, id } = {}) => {
  if (!unlocked) throw new Error('bloqueado');
  if (!passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  const op = t2kLeer().find(x => x.id === id);
  if (!op) throw new Error('Esa operación no existe.');
  if (op.estado === 'hecho') return { hecho: true };
  t2kLanzar(op, t2kWallets({ tronWalletId: op.wallets.tron, ethWalletId: op.wallets.eth, kdaWalletId: op.wallets.kda }));
  return { ok: true };
});

ipcMain.handle('bridge:config', () => loadConfig().bridge);
const walletById = (id) => unlocked.data.wallets.find(w => w.id === id);
// Saldos de los tokens del puente según dirección: 'evm2kda' lee saldos EVM; 'kda2evm' lee saldos Kadena.
ipcMain.handle('bridge:tokens', async (_e, { walletId, dir }) => {
  if (!unlocked) throw new Error('bloqueado');
  const w = walletById(walletId); const b = loadConfig().bridge; if (!w) return [];
  if (dir === 'evm2kda') {
    if (!w.eth) return [];
    // + las rutas de colateral, con su nombre de Ethereum (kb-KDA): es lo que el usuario tiene alli
    const deEth = [...b.routes, ...(b.nativas || []).map(n => ({ ...n, symbol: n.evmSymbol }))];
    return bridge.getEvmBalances({ rpc: await rpcEvmPuente(), address: w.eth.address, routes: deEth });
  }
  if (!w.kda) return [];
  const kb = await bridge.getKadenaBalances({ node: b.kda.node, networkId: b.kda.networkId, chain: b.kda.chain, routes: b.routes, account: w.kda.account });
  // + KDA nativo (rutas de colateral): solo en este sentido, Kadena → Ethereum
  const nat = await bridge.getKdaNativa({ node: b.kda.node, networkId: b.kda.networkId, chain: b.kda.chain, rutas: b.nativas || [], account: w.kda.account });
  return [...kb, ...nat];
});
// Ruta del puente por simbolo. Las de colateral se piden por su nombre en la orilla de salida:
// KDA saliendo de Kadena, kb-KDA saliendo de Ethereum. Asi no se puede pedir "KDA" desde Ethereum
// ni "kb-KDA" desde Kadena, donde no existen.
function rutaPuente(b, symbol, dir) {
  const r = b.routes.find(x => x.symbol === symbol); if (r) return r;
  const n = (b.nativas || []).find(x => (dir === 'evm2kda' ? x.evmSymbol : x.symbol) === symbol);
  if (n) return n;
  throw new Error('Token no válido.');
}
ipcMain.handle('bridge:dryrun', async (_e, { dir, fromWalletId, symbol, recipient, amount }) => {
  if (!unlocked) throw new Error('bloqueado');
  const w = walletById(fromWalletId) || active(); const b = loadConfig().bridge;
  const route = rutaPuente(b, symbol, dir === 'evm2kda' ? 'evm2kda' : 'kda2evm');
  if (dir === 'evm2kda') {
    if (!w.eth) throw new Error('La wallet origen no tiene cuenta EVM.');
    return bridge.dryRunEvm2Kda({ rpc: await rpcEvmPuente(), router: route.evmRouter, evmToken: route.evmToken, fromAddress: w.eth.address, kadenaAccount: recipient, amount, decimals: route.decimals, kadenaDomain: b.kda.domain, kadenaChain: b.kda.chain, sinPermiso: !!route.colateral });
  }
  if (!w.kda) throw new Error('La wallet origen no tiene cuenta KDA.');
  return bridge.dryRunKda2Evm({ node: b.kda.node, networkId: b.kda.networkId, chain: b.kda.chain, senderAccount: w.kda.account, senderPubKey: w.kda.public, kadenaModule: route.kadenaModule, evmDomain: b.evm.domain, recipientEvmAddr: recipient, amount, colateral: route.colateral });
});
// ENVÍO REAL del puente (mueve fondos). Exige la contraseña de la bóveda.
ipcMain.handle('bridge:send', async (_e, { dir, passphrase, fromWalletId, symbol, recipient, amount }) => {
  if (!unlocked) throw new Error('bloqueado');
  const w = walletById(fromWalletId) || active(); const b = loadConfig().bridge;
  // Con Ledger: Ethereum→Kadena SÍ (approve+transferRemote son txs EVM que el aparato firma);
  // Kadena→EVM NO todavía (el dispatch es código Pact arbitrario → firma ciega, fase futura).
  if (w.ledger && dir !== 'evm2kda') throw new Error('El puente Kadena→EVM con Ledger llegará más adelante (necesita firmar código Pact en el aparato). El sentido Ethereum→Kadena sí funciona con Ledger.');
  if (!w.ledger && !passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  const route = rutaPuente(b, symbol, dir === 'evm2kda' ? 'evm2kda' : 'kda2evm');
  if (dir === 'evm2kda') {
    if (!w.eth) throw new Error('La wallet origen no tiene cuenta EVM.');
    const onStep = (d) => { try { _e.sender.send('bridge:step', d); } catch (_) {} };
    // saldo del destino en Kadena: el kb-* de la ruta, o KDA nativo si la ruta es de colateral
    const kb = async () => (route.colateral
      ? await bridge.getKdaNativa({ node: b.kda.node, networkId: b.kda.networkId, chain: b.kda.chain, rutas: [route], account: recipient })
      : await bridge.getKadenaBalances({ node: b.kda.node, networkId: b.kda.networkId, chain: b.kda.chain, routes: [route], account: recipient }))[0].balance;
    const before = await kb().catch(() => 0);
    const res = await bridge.sendEvm2Kda({ rpc: await rpcEvmPuente(), secretHex: w.ledger ? undefined : w.eth.secret, ledgerIndex: w.ledger ? w.hwIndex : undefined, router: route.evmRouter, token: route.evmToken, kadenaAccount: recipient, amount, decimals: route.decimals, kadenaDomain: b.kda.domain, kadenaChain: b.kda.chain, sinPermiso: !!route.colateral }, onStep);
    // Al historial YA, como "en camino": si el usuario cierra la app en mitad de la espera, el
    // envio no desaparece y el vigilante lo sigue comprobando al volver a abrir.
    const entrada = { type: 'bridge', dir: 'evm2kda', wallet: w.label || '', amount, symbol, msgId: res.messageId || null, estado: 'pendiente', desc: `Puente ${amount} ${symbol} · Ethereum → Kadena (en camino)`, to: recipient, id: res.txHash };
    logHistory(entrada);
    const arrived = await esperarEntrega({ entrada, onStep, step: 'kadena', notas: { relay: NOTA_RELAY_KDA, ok: NOTA_OK_KDA, tarda: NOTA_TARDA_KDA },
      // sin messageId (no deberia pasar) se cae al metodo viejo: comparar el saldo kb-* del destino
      porSaldo: res.messageId ? null : { antes: before, leer: kb } });
    return { ...res, arrived };
  }
  // KADENA -> EVM real: dispatch firmado en el fork + espera de llegada del token al lado EVM
  if (!w.kda) throw new Error('La wallet origen no tiene cuenta KDA.');
  const onStep = (d) => { try { _e.sender.send('bridge:step', d); } catch (_) {} };
  // Devuelve null cuando no se pudo preguntar. Antes devolvia 0, y un 0 falso al principio hacia
  // que CUALQUIER lectura posterior pareciera "ha llegado el dinero". Mejor no saber que mentir.
  const evmBal = async () => { try { const v = (await bridge.getEvmBalances({ rpc: await rpcEvmPuente(), address: recipient, routes: [route] }))[0].balance; return (v === null || v === undefined) ? null : v; } catch (_) { return null; } };
  const before = await evmBal();
  const res = await bridge.sendKda2Evm({ node: b.kda.node, networkId: b.kda.networkId, chain: b.kda.chain, senderAccount: w.kda.account, senderPubKey: w.kda.public, secretHex: w.kda.secret, kadenaModule: route.kadenaModule, evmDomain: b.evm.domain, recipientEvmAddr: recipient, amount, colateral: route.colateral }, onStep);
  if (res.minedOk === false) throw new Error('La tx falló en Kadena: ' + JSON.stringify(res.error || {}).slice(0, 160));
  let arrived = false;
  if (res.minedOk) {
    const entrada = { type: 'bridge', dir: 'kda2evm', wallet: w.label || '', amount, symbol, msgId: res.messageId || null, estado: 'pendiente', desc: `Puente ${amount} ${symbol} · Kadena → Ethereum (en camino)`, to: recipient, id: res.requestKey };
    logHistory(entrada);
    arrived = await esperarEntrega({ entrada, onStep, step: 'evm', notas: { relay: NOTA_RELAY, ok: NOTA_OK, tarda: NOTA_TARDA },
      porSaldo: res.messageId ? null : { antes: before, leer: evmBal } });
  } else {
    // sin confirmacion de minado no hay messageId: queda en el historial como envio a secas
    logHistory({ type: 'bridge', dir: 'kda2evm', wallet: w.label || '', amount, symbol, desc: `Puente ${amount} ${symbol} · Kadena → Ethereum (sin confirmar)`, to: recipient, id: res.requestKey });
  }
  return { ...res, txHash: res.requestKey, arrived };
});

// La espera visible tras un envio por el puente. La entrega la hace el rele, no Koberlet: aqui
// solo se le pregunta al mailbox de destino cada 15 s, durante un rato razonable, y se le va
// diciendo al usuario que todo va bien. Si se acaba el rato sin entrega, NO es un fallo: la
// entrada queda "en camino" en el historial y el vigilante de fondo sigue preguntando.
// `porSaldo` es el metodo antiguo (comparar saldos), solo por si no hubiera messageId.
const PUENTE_ESPERA_VISIBLE = 40; // x 15 s = 10 minutos en la ventana; despues, en segundo plano
async function esperarEntrega({ entrada, onStep, step, notas, porSaldo }) {
  const reloj = (seg) => Math.floor(seg / 60) + ':' + String(seg % 60).padStart(2, '0');
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  onStep({ step, status: 'run', detail: 'esperando al relé · 0:00', nota: notas.relay });
  armarVigilantePuente();
  const t0 = Date.now();
  let antes = porSaldo ? porSaldo.antes : null;
  for (let i = 0; i < PUENTE_ESPERA_VISIBLE; i++) {
    await sleep(15000);
    let llego = null;
    if (porSaldo) {
      const ahora = await porSaldo.leer();
      if (ahora === null) llego = null;                         // no se pudo leer: ni confirma ni desmiente
      else if (antes === null) { antes = ahora; llego = null; }  // primera lectura buena: referencia
      else llego = ahora > antes + 1e-9;
    } else {
      // el vigilante de fondo puede haberlo marcado ya entre dos vueltas
      const h = loadHistory().find(x => x.id === entrada.id);
      llego = (h && h.estado === 'entregado') ? true : await comprobarPuente(entrada).catch(() => null);
    }
    if (llego === true) {
      const h = loadHistory().find(x => x.id === entrada.id);
      if (h && h.estado !== 'entregado') marcarEntregado(h);
      onStep({ step, status: 'ok', detail: 'recibido · ' + reloj(Math.round((Date.now() - t0) / 1000)), nota: notas.ok });
      return true;
    }
    onStep({ step, status: 'run', detail: 'esperando al relé · ' + reloj(Math.round((Date.now() - t0) / 1000)) });
  }
  onStep({ step, status: 'pending', detail: 'en camino · ' + reloj(Math.round((Date.now() - t0) / 1000)), nota: notas.tarda });
  return false;
}

// Mercado: swap KDA <-> kb-USDC en el pool del fork (kaddex.exchange, chain 2). No custodial: firma el main con la clave de la wallet.
ipcMain.handle('swap:quote', async (_e, { dir, amount }) => swap.quote(dir, amount));
// La cuenta al reves del atajo: solo rellena la casilla de la cantidad.
ipcMain.handle('swap:cuanto-entrego', async (_e, { dir, salida }) => swap.cantidadPara(dir, salida));
// Swap USDC <-> ETH en Uniswap (Ethereum mainnet), para reponer ETH de gas con USDC
ipcMain.handle('ethswap:quote', async (_e, { dir, amount }) => ethswap.quote({ rpc: loadConfig().evm.find(n => n.key === 'eth').rpc, dir, amount }));
ipcMain.handle('ethswap:exec', async (_e, { passphrase, walletId, dir, amount, minOut }) => {
  if (!unlocked) throw new Error('bloqueado');
  if (!passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  const w = walletById(walletId); if (!w || !w.eth) throw new Error('Wallet EVM no válida.');
  if (w.ledger) throw new Error('El swap de Uniswap con wallets Ledger llegará más adelante. Usa una wallet normal.');
  const onStep = (d) => { try { _e.sender.send('bridge:step', d); } catch (_) {} };
  const r = await ethswap.swap({ rpc: loadConfig().evm.find(n => n.key === 'eth').rpc, secretHex: w.eth.secret, dir, amount, minOut }, onStep);
  logHistory({ type: 'send-evm', wallet: w.label || '', desc: `Swap ${amount} ${dir === 'usdc2eth' ? 'USDC → ETH' : 'ETH → USDC'} (Uniswap)`, to: w.eth.address, id: r.txHash });
  return r;
});
ipcMain.handle('swap:exec', async (_e, { passphrase, walletId, dir, amount, slippage }) => {
  if (!unlocked) throw new Error('bloqueado');
  if (!passOk(passphrase)) throw new Error('Contraseña incorrecta.');
  const w = unlocked.data.wallets.find(x => x.id === walletId) || active();
  if (!w || !w.kda) throw new Error('Necesitas una wallet Kadena para operar en el mercado.');
  if (w.ledger) throw new Error('El Mercado con wallets Ledger llegará más adelante (necesita firma de código Pact arbitrario). Usa una wallet normal.');
  const r = await swap.swap({ dir, amountIn: amount, account: w.kda.account, publicHex: w.kda.public, secretHex: w.kda.secret, slippage });
  logHistory({ type: 'swap', wallet: w.label, desc: `Swap ${amount} ${dir === 'compra' ? 'kb-USDC → KDA' : 'KDA → kb-USDC'} · mín ${r.minOut}`, id: r.requestKey });
  return r;
});
const shortA = (a) => (a && a.length > 14) ? a.slice(0, 8) + '…' + a.slice(-4) : (a || '');
const tokLabel = (t) => t === 'coin' ? 'KDA' : (String(t).endsWith('kb-USDC') ? 'kb-USDC' : String(t).split('.').pop());
// Caché incremental del historial on-chain por cuenta: guarda local y solo pide al indexador lo NUEVO (?desde=).
const HISTCACHE = () => path.join(app.getPath('userData'), 'history-cache.json');
const loadHistCache = () => { try { return JSON.parse(fs.readFileSync(HISTCACHE(), 'utf8')); } catch (_) { return {}; } };
const saveHistCache = (o) => { try { fs.writeFileSync(HISTCACHE(), JSON.stringify(o)); } catch (_) {} };
async function fetchAccountTxs(account) {
  const cache = loadHistCache();
  const prev = cache[account] || [];
  let url = KDAINDEX + '/txs/account/' + encodeURIComponent(account) + '?limit=50';
  if (prev.length) { const last = prev.reduce((m, t) => (t.blockTime > m ? t.blockTime : m), prev[0].blockTime); url += '&desde=' + String(last).slice(0, 10); } // solo lo nuevo desde el último día conocido
  try {
    const r = await fetch(url, { headers: KDAINDEX_CAB, signal: AbortSignal.timeout(6000) });
    const arr = await r.json();
    if (Array.isArray(arr)) {
      const byKey = {};
      for (const t of prev) byKey[t.requestKey + '|' + t.idx] = t;
      for (const t of arr) byKey[t.requestKey + '|' + t.idx] = t;
      const merged = Object.values(byKey).sort((a, b) => (b.blockTime > a.blockTime ? 1 : -1)).slice(0, 300);
      cache[account] = merged; saveHistCache(cache);
      return merged;
    }
  } catch (_) {}
  return prev; // sin indexador: devuelve lo cacheado (resiliente a caídas)
}
// Historial de UNA wallet (la seleccionada): on-chain de su cuenta KDA vía kdaindex + local (EVM/puente de esa wallet).
// Lo que el nodo guarda de una transaccion ya minada: estado, gas, resultado y
// eventos. Es una consulta SUELTA a /poll, sin reintentos ni esperas: la tx ya
// paso, o esta o no esta. (kda.pollResult es para esperar a una recien enviada:
// duerme 3 s antes del primer intento y reintenta 12 veces.)
ipcMain.handle('tx:info', async (_e, { requestKey, chain, redKey } = {}) => {
    const rk = String(requestKey || '').trim();
    if (!/^[A-Za-z0-9_-]{40,50}$/.test(rk)) throw new Error('requestKey no valido.');
    const ch = String(chain === undefined || chain === null ? '' : chain).trim();
    if (!/^([0-9]|1[0-9])$/.test(ch)) throw new Error('chain no valida (0-19).');
    const c = loadConfig();
    // Se busca en TODAS las redes definidas, no solo en la activa: se trabaja a
    // ratos en una red y a ratos en otra, y el usuario no tiene por que saber
    // de cual era una transaccion para poder mirarla. Orden: la pedida, luego
    // las habilitadas, luego el resto. Se para en la primera que la tenga.
    const todas = c.kda.networks || [];
    const pedida = redKdaPorClave(redKey);
    const orden = [];
    for (const r of [pedida, ...todas.filter(r => r.enabled), ...todas]) {
        if (r && !orden.some(x => x.key === r.key)) orden.push(r);
    }
    if (!orden.length) throw new Error('No hay redes de Kadena configuradas.');
    const fallos = [];
    for (const red of orden) {
        const url = `${red.node}/chainweb/0.0/${red.networkId}/chain/${ch}/pact/api/v1/poll`;
        try {
            const res = await fetch(url, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ requestKeys: [rk] }),
                signal: AbortSignal.timeout(12000)
            });
            const j = await res.json();
            const ent = j && j[rk];
            if (ent) {
                return { encontrada: true, requestKey: rk, chain: ch, red: red.name,
                         nodo: red.node, networkId: red.networkId, datos: ent,
                         buscadaEn: orden.map(r => r.name) };
            }
        } catch (e) {
            fallos.push(`${red.name}: ${String(e.message || e).slice(0, 60)}`);
        }
    }
    return { encontrada: false, requestKey: rk, chain: ch,
             red: orden[0].name, nodo: orden[0].node, networkId: orden[0].networkId,
             datos: null, buscadaEn: orden.map(r => r.name),
             fallos: fallos.length ? fallos : null };
});

ipcMain.handle('history:list', async (_e, { walletId } = {}) => {
  const out = [];
  if (!unlocked) return out;
  const wallets = walletId ? unlocked.data.wallets.filter(w => w.id === walletId) : unlocked.data.wallets;
  await Promise.all(wallets.filter(w => w.kda).map(async (w) => {
    const arr = await fetchAccountTxs(w.kda.account); // caché + solo el delta nuevo
    for (const t of arr) {
      const inbound = t.toAccount === w.kda.account;
      const other = inbound ? (t.fromAccount || '(acuñado)') : t.toAccount;
      // dir/amt/tok/wlabel/other/chain van estructurados para que el renderer los traduzca (ES/EN); title/sub quedan de respaldo
      out.push({ ts: Date.parse(t.blockTime), kind: inbound ? 'in' : 'out', dir: inbound ? 'in' : 'out', amt: t.amount, tok: tokLabel(t.token), wlabel: w.label, other: shortA(other), chain: t.chain, title: `${inbound ? 'Recibido' : 'Enviado'} ${t.amount} ${tokLabel(t.token)}`, sub: `${w.label} · ${inbound ? 'de' : 'a'} ${shortA(other)} · chain ${t.chain}`, id: t.requestKey });
    }
  }));
  const labels = new Set(wallets.map(w => w.label));
  for (const h of loadHistory()) {
    if ((h.type === 'send-evm' || h.type === 'bridge') && (!walletId || labels.has(h.wallet))) {
      // los puentes llevan ademas su estado (pendiente/entregado) y datos sueltos para que el renderer los traduzca
      out.push({ ts: h.ts, kind: h.type, title: h.desc, sub: (h.wallet || '') + (h.to ? ' → ' + shortA(h.to) : ''), id: h.id,
        ...(h.type === 'bridge' ? { bdir: h.dir, estado: h.estado, amt: h.amount, tok: h.symbol, wlabel: h.wallet, other: shortA(h.to || ''), conMsgId: !!h.msgId } : {}) });
    }
  }
  // Abrir el historial es buen momento para repasar los puentes en camino (no bloquea: si alguno llego, llega el aviso)
  armarVigilantePuente();
  out.sort((a, b) => b.ts - a.ts);
  return out.slice(0, 80);
});

ipcMain.handle('qr', (_e, text) => QRCode.toDataURL(text, { margin: 1, width: 240 }));
ipcMain.handle('prices', () => getPricesFull()); // idea 5/6: variación 24h + eur para el dashboard y el conversor
// Idea 12: copia de seguridad cifrada de la bóveda. vault.json YA está cifrado (AES-256-GCM), así que la copia es segura.
ipcMain.handle('vault:backup', async () => {
  if (!vault.existe(VAULT())) throw new Error('No hay bóveda que copiar.');
  const win = BrowserWindow.getAllWindows()[0];
  const d = new Date().toISOString().slice(0, 10);
  const { canceled, filePath } = await dialog.showSaveDialog(win, { title: 'Guardar copia cifrada de la bóveda', defaultPath: `koberlet-boveda-${d}.json`, filters: [{ name: 'Bóveda cifrada Koberlet', extensions: ['json'] }] });
  if (canceled || !filePath) return { ok: false };
  fs.copyFileSync(VAULT(), filePath);
  return { ok: true, path: filePath };
});
// Restaurar una copia: elige fichero, verifica que abre con la contraseña dada, respalda la actual y la instala. Deja la app bloqueada.
ipcMain.handle('vault:restore', async (_e, { passphrase }) => {
  const win = BrowserWindow.getAllWindows()[0];
  const { canceled, filePaths } = await dialog.showOpenDialog(win, { title: 'Restaurar copia de la bóveda', filters: [{ name: 'Bóveda cifrada Koberlet', extensions: ['json'] }], properties: ['openFile'] });
  if (canceled || !filePaths || !filePaths[0]) return { ok: false };
  const raw = fs.readFileSync(filePaths[0], 'utf8');
  let obj; try { obj = JSON.parse(raw); } catch (_) { throw new Error('El fichero no es una bóveda válida.'); }
  if (!obj.kdf || !obj.iv || !obj.tag || !obj.ct) throw new Error('El fichero no parece una bóveda de Koberlet.');
  const tmp = path.join(app.getPath('userData'), 'vault-restore-tmp.json');
  fs.writeFileSync(tmp, raw, { mode: 0o600 });
  try { vault.abrir(tmp, passphrase); } catch (e) { fs.rmSync(tmp, { force: true }); throw new Error('La contraseña no abre esa copia (¿es la de ese backup?).'); }
  fs.rmSync(tmp, { force: true });
  if (vault.existe(VAULT())) backupVault(); // respaldo del actual con fecha antes de sustituir
  fs.copyFileSync(filePaths[0], VAULT());
  unlocked = null; if (lockTimer) { clearTimeout(lockTimer); lockTimer = null; }
  return { ok: true };
});
// Exportar historial a CSV (idea 4): el renderer pasa las filas ya formateadas; guardamos con diálogo nativo.
ipcMain.handle('history:export', async (_e, { rows, filename }) => {
  const win = BrowserWindow.getAllWindows()[0];
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Exportar historial', defaultPath: filename || 'koberlet-historial.csv',
    filters: [{ name: 'CSV', extensions: ['csv'] }]
  });
  if (canceled || !filePath) return { ok: false };
  const esc = (v) => { const s = String(v == null ? '' : v); return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const head = ['Fecha', 'Tipo', 'Descripción', 'Contraparte', 'Chain', 'Id/Tx'];
  const csv = '﻿' + [head.join(';')].concat((rows || []).map(r => [r.fecha, r.tipo, r.desc, r.other, r.chain, r.id].map(esc).join(';'))).join('\r\n');
  fs.writeFileSync(filePath, csv, 'utf8');
  return { ok: true, path: filePath };
});

// ===== NFT: piezas de las wallets (lectura) =====
// El ledger de Kadena no sabe listar los tokens de una cuenta, así que las piezas
// salen del descubridor de la red (si lo hay) y de las que el usuario añade a
// mano, y SIEMPRE se confirman contra la cadena antes de enseñarlas.
const nftLib = require('./lib/nft');

function nftManualPath() { return path.join(app.getPath('userData'), 'nft-manual.json'); }

function leerManuales() {
    try { return JSON.parse(fs.readFileSync(nftManualPath(), 'utf8')); } catch (e) { return {}; }
}
function guardarManuales(m) {
    fs.writeFileSync(nftManualPath(), JSON.stringify(m, null, 2), 'utf8');
}
function redKdaPorClave(clave) {
    const c = loadConfig();
    return (c.kda.networks || []).find(r => r.key === clave) || null;
}
// Miniatura con lo que ya trae Electron: nada de dependencias nuevas. Si el
// formato no lo entiende (algún WebP raro), devuelve null y se usa el original.
async function miniatura(datos, tipo) {
    const img = nativeImage.createFromBuffer(datos);
    if (img.isEmpty()) return null;
    const { width } = img.getSize();
    const chica = width > 420 ? img.resize({ width: 420, quality: 'good' }) : img;
    return chica.toDataURL();
}

function localDeRed(red) {
    // lib/kda.local(node, networkId, chain, code) -> aquí se fija la red
    return (code, chain) => kda.local(red.node, red.networkId, chain || '0', code);
}

ipcMain.handle('nft:list', async (_e, { walletId, redKey } = {}) => {
    const w = unlocked.data.wallets.find(x => x.id === walletId);
    if (!w || w.kind !== 'kda') throw new Error('Elige una wallet de Kadena');
    const red = redKdaPorClave(redKey);
    if (!red) throw new Error('Red no encontrada');
    if (!red.nft || !red.nft.ledger) return { piezas: [], sinSoporte: true, red: red.name };
    const cuenta = w.kda.account;
    const manuales = (leerManuales()[`${redKey}|${cuenta}`]) || [];
    const { piezas, avisoDescubridor } = await nftLib.piezasDe(localDeRed(red), red, cuenta, manuales, { reducir: miniatura });
    return { piezas, cuenta, red: red.name, redKey, conDescubridor: !!red.nft.descubridor, avisoDescubridor };
});

ipcMain.handle('nft:add', async (_e, { walletId, redKey, id } = {}) => {
    const w = unlocked.data.wallets.find(x => x.id === walletId);
    if (!w || w.kind !== 'kda') throw new Error('Elige una wallet de Kadena');
    const red = redKdaPorClave(redKey);
    if (!red || !red.nft || !red.nft.ledger) throw new Error('Esta red no tiene NFT configurados');
    const cuenta = w.kda.account;
    const pieza = await nftLib.comprobarPieza(localDeRed(red), red, cuenta, String(id || '').trim(), { reducir: miniatura });
    const m = leerManuales();
    const clave = `${redKey}|${cuenta}`;
    m[clave] = [...new Set([...(m[clave] || []), pieza.id])].slice(0, 200);
    guardarManuales(m);
    return { ok: true, pieza };
});

// ¿dejaría el contrato mover esta pieza? Se pregunta antes de pedir la contraseña
ipcMain.handle('nft:comprobar', async (_e, { walletId, redKey, id, destino } = {}) => {
    const w = unlocked.data.wallets.find(x => x.id === walletId);
    if (!w || w.kind !== 'kda') throw new Error('Elige una wallet de Kadena');
    const red = redKdaPorClave(redKey);
    if (!red || !red.nft) throw new Error('Esta red no tiene NFT configurados');
    const simular = (code, data, clist, chain) => kda.simularFirmada({
        node: red.node, networkId: red.networkId, chain, code, data, clist,
        from: w.kda.account, publicHex: w.kda.public });
    return nftLib.comprobarEnvio(simular, red, w.kda.account, id, String(destino || '').trim());
});

ipcMain.handle('nft:enviar', async (_e, { walletId, redKey, id, destino, passphrase } = {}) => {
    const w = unlocked.data.wallets.find(x => x.id === walletId);
    if (!w || w.kind !== 'kda') throw new Error('Elige una wallet de Kadena');
    if (w.ledger) throw new Error('Con Ledger todavía no: enviar un NFT firma código Pact y el '
                                  + 'aparato lo mostraría como firma ciega.');
    if (!passOk(passphrase)) throw new Error('Contraseña incorrecta.');
    const red = redKdaPorClave(redKey);
    if (!red || !red.nft) throw new Error('Esta red no tiene NFT configurados');
    const partes = nftLib._tx(red.nft.ledger, id, w.kda.account, String(destino || '').trim());
    const r = await kda.enviarNft({
        node: red.node, networkId: red.networkId, chain: red.nft.chain || '0',
        ...partes, from: w.kda.account, secretHex: w.kda.secret, publicHex: w.kda.public });
    const res = await kda.pollResult({ node: red.node, networkId: red.networkId,
        chain: red.nft.chain || '0', requestKey: r.requestKey });
    return { ...r, resultado: res };
});

// Valida una cuenta Kadena con el MISMO criterio que usa el envio (lib/kda.js), para que
// la agenda no rechace cuentas que la cadena si acepta (gasolineras c:, keysets r:, vanity...).
ipcMain.handle('kda:validar', (_e, cuenta) => kda.validKdaAccount(String(cuenta || '')));

ipcMain.handle('nft:remove', (_e, { walletId, redKey, id } = {}) => {
    const w = unlocked.data.wallets.find(x => x.id === walletId);
    if (!w) throw new Error('wallet no encontrada');
    const m = leerManuales();
    const clave = `${redKey}|${w.kda.account}`;
    m[clave] = (m[clave] || []).filter(x => x !== id);
    guardarManuales(m);
    return { ok: true };
});

ipcMain.handle('config:get', () => loadConfig());
ipcMain.handle('config:set', (_e, c) => {
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('config inválida');
  // Se guarda tal cual, pero loadConfig() reconstruye kda/evm/bridge desde DEFAULT y solo respeta
  // enabled/rpc(https)/updateMode — los campos sensibles de firma nunca los fija el renderer (Alex #4).
  saveConfig(c); return { ok: true };
});

// ---- Nodos de Kadena: verlos, medirlos y elegirlos ----
// El renderer NO puede poner un nodo cualquiera y ya: pasa por kdanodo.configurar,
// que tira lo que no sea https, y los de fábrica van siempre en la lista. Es la
// misma norma que con los RPC de EVM (auditoría Alex #4).
ipcMain.handle('nodos:estado', () => kdanodo.verEstado());

ipcMain.handle('nodos:sondear', async () => { await kdanodo.sondear(); return kdanodo.verEstado(); });

ipcMain.handle('nodos:guardar', async (_e, { nodos, fijo } = {}) => {
  const c = loadConfig();
  const propios = (Array.isArray(nodos) ? nodos : [])
    .filter(kdanodo.urlValida)
    .filter(u => !kdanodo.DE_FABRICA.includes(u))     // los de fábrica no se guardan: salen del código
    .slice(0, 10);                                    // una lista larga solo sirve para tardar más en sondear
  c.kda.nodos = propios;
  c.kda.nodoFijo = (typeof fijo === 'string' && kdanodo.urlValida(fijo)) ? fijo : null;
  saveConfig(c);
  kdanodo.configurar({ lista: c.kda.nodos, fijo: c.kda.nodoFijo });
  await kdanodo.sondear();
  try { swap.C.node = kdanodo.mejor(); } catch (_) {}
  return kdanodo.verEstado();
});

// ---- Versión + auto-update vía descargas.dnns.es (latest.json {version,url,appUrl,sha256,sig,notes}) ----
const APP_VERSION = require('./package.json').version;
const UPDATE_URL = 'https://descargas.dnns.es/kob7t2m9x4/koberlet';
// Clave PÚBLICA de firma de updates (Ed25519). La privada vive SOLO en la máquina de publicación (fuera del repo).
// El updater exige que el paquete descargado case con este sha256 Y que la firma sobre ese sha256 valide con esta clave.
// Así, ni un servidor de descargas comprometido ni un MITM pueden colar código (no tienen la privada).
const UPDATE_PUBKEY = '57e9f4fae9fcfa361e58b702cf83ff9b8b806d606a2e741b40b77ed2866bb4e4';
// Pagina publica de descargas. Se usa SOLO donde el auto-update no se puede aplicar (macOS):
// alli el boton lleva aqui, que siempre ofrece el .dmg mas nuevo. Es una constante del codigo,
// no un campo de latest.json: asi un servidor que mienta no puede cambiar a donde lleva el boton.
const PAGINA_DESCARGAS = 'https://koberlet.dnns.es/';
const nacl = require('tweetnacl');
const { verificarPaquete } = require('./lib/actualizacion');
const cmpVer = (a, b) => { const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return 1; if ((pa[i] || 0) < (pb[i] || 0)) return -1; } return 0; };
// `sistema` sale de aqui y no de navigator: la pantalla lo necesita para no ofrecer la
// actualizacion automatica donde no se puede aplicar (solo Windows).
ipcMain.handle('app:info', () => ({ version: APP_VERSION, sistema: process.platform }));
ipcMain.handle('update:check', async () => {
  try {
    const r = await fetch(UPDATE_URL + '/latest.json', { signal: AbortSignal.timeout(6000), cache: 'no-store' });
    const j = await r.json();
    // SEGURIDAD (revisión 2026-07-21 #1): latest.json NO va firmado (solo el paquete sí). Por eso `version` y `url`
    // se validan en origen antes de que el renderer los use: version debe ser semver estricto, y url debe colgar del
    // origen oficial. Así, aunque el server de descargas o un MITM mienta, no cuela markup ni redirige el botón.
    const ver = (j && typeof j.version === 'string' && /^\d+\.\d+\.\d+$/.test(j.version)) ? j.version : null;
    const newer = ver && cmpVer(ver, APP_VERSION) > 0;
    const url = (j && typeof j.url === 'string' && j.url.startsWith(UPDATE_URL + '/')) ? j.url : (UPDATE_URL + '/');
    // Novedades. `notes` es SIEMPRE un texto (las versiones antiguas lo pintan
    // tal cual: si aquí llegara un objeto, enseñarían "[object Object]"), y el
    // idioma va aparte en `notes_i18n = {es, en}`. Se prefiere el idioma si está.
    let notes = typeof j.notes === 'string' ? j.notes.slice(0, 4000) : '';
    const porIdioma = j.notes_i18n;
    if (porIdioma && typeof porIdioma === 'object' && !Array.isArray(porIdioma)) {
      const limpio = {};
      for (const k of ['es', 'en']) {
        if (typeof porIdioma[k] === 'string') limpio[k] = porIdioma[k].slice(0, 4000);
      }
      if (Object.keys(limpio).length) notes = limpio;
    }
    // Huella del INSTALADOR completo (el zip que se pasa a otra persona). El instalador no
    // se actualiza solo, así que no puede verificarse a sí mismo: la huella se enseña para
    // que quien lo reparta la dicte aparte y el que lo baje pueda comprobarla con
    // `Get-FileHash` antes de abrirlo (auditoría A-1). Formato validado en origen.
    const urlSha256 = (typeof j.urlSha256 === 'string' && /^[0-9a-f]{64}$/.test(j.urlSha256.toLowerCase()))
      ? j.urlSha256.toLowerCase() : null;
    // El auto-update in-place es de Windows: cambia `resources/app` con PowerShell y un .bat,
    // y en macOS ni la carpeta esta ahi ni existe PowerShell. Se avisa igual de la version
    // nueva -eso vale en los tres sistemas-, pero el boton baja el instalador en vez de
    // prometer una actualizacion que luego no se puede aplicar (visto 2026-09-17: un Mac en
    // la 2.8.5 veia el cartel de la 2.9.0 y el boton no hacia nada bueno).
    const puedeAuto = process.platform === 'win32' && !!j.appUrl;
    return { current: APP_VERSION, latest: ver, newer: !!newer, url, urlSha256,
      canAuto: puedeAuto, urlPagina: puedeAuto ? null : PAGINA_DESCARGAS, notes };
  } catch (_) { return { current: APP_VERSION, latest: null, newer: false }; }
});
// SEGURIDAD (revisión 2026-07-21 #1b): el único uso de open:external es el botón de descarga del update, que apunta
// al origen oficial. Se restringe a ese origen para que un latest.json manipulado no pueda abrir un host arbitrario.
// La pagina publica de descargas se admite tal cual (igualdad exacta, no prefijo) porque es
// a donde lleva el boton cuando el auto-update no se puede aplicar.
ipcMain.handle('open:external', (_e, url) => {
  if (typeof url !== 'string') return;
  if (url === PAGINA_DESCARGAS || url.startsWith(UPDATE_URL + '/')) shell.openExternal(url);
});

// Auto-update IN-PLACE: descarga SOLO el código nuevo (resources/app) y lo cambia con un .bat al cerrar,
// preservando la bóveda (MonederoDNNS-datos vive junto al .exe, fuera de resources/app). No pierde nada.
const { spawn } = require('child_process');
ipcMain.handle('update:apply', async () => {
  // Cinturon: la pantalla ya no ofrece el boton fuera de Windows, pero el canal sigue ahi.
  if (process.platform !== 'win32') throw new Error('En este sistema la version nueva se baja a mano desde la pagina de descargas.');
  const r = await fetch(UPDATE_URL + '/latest.json', { signal: AbortSignal.timeout(8000), cache: 'no-store' });
  const j = await r.json();
  const appUrl = j.appUrl; // zip que contiene SOLO la carpeta app (el código)
  if (!appUrl) throw new Error('Esta versión no admite auto-update in-place (falta appUrl).');
  // SEGURIDAD (auditoría Alex #1): el paquete debe venir del origen oficial y traer sha256 + firma.
  if (!appUrl.startsWith(UPDATE_URL + '/')) throw new Error('Origen del paquete no autorizado (debe ser descargas.dnns.es).');
  if (!j.sha256 || !j.sig) throw new Error('El paquete no está firmado; actualización rechazada por seguridad.');
  const exe = app.getPath('exe'); const exeDir = path.dirname(exe); const exeName = path.basename(exe);
  const resDir = path.join(exeDir, 'resources');
  // Carpeta ÚNICA por intento: si un intento anterior dejó su bat vivo (bloquea la carpeta), borrar el
  // _update compartido lanzaba ENOTEMPTY y encima vaciaba a medias el paquete del otro intento (visto 2026-07-22).
  const upd = path.join(exeDir, '_update-' + Date.now());
  for (const d of fs.readdirSync(exeDir)) if (d === '_update' || d.startsWith('_update-')) { try { fs.rmSync(path.join(exeDir, d), { recursive: true, force: true }); } catch (_) {} }
  fs.mkdirSync(upd, { recursive: true });
  // 1) descargar
  const res = await fetch(appUrl, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error('descarga falló: ' + res.status);
  const bytes = Buffer.from(await res.arrayBuffer());
  // 1b) VERIFICAR integridad, autenticidad y que no vuelve atras ANTES de tocar nada
  // (lib/actualizacion.js, probado en test/actualizacion.test.js).
  const { version: verNueva } = verificarPaquete(j, bytes, APP_VERSION, UPDATE_PUBKEY);
  const zipPath = path.join(upd, 'app.zip');
  fs.writeFileSync(zipPath, bytes);
  // 2) extraer con PowerShell (queda upd/app)
  // Las comillas simples de la ruta se duplican: el nombre de usuario de Windows puede
  // llevar apóstrofo (O'Brien) y sin esto el comando se rompe por la mitad (auditoría M-3).
  const ps = (p) => String(p).replace(/'/g, "''");
  const correr = (cmd, args) => new Promise((resolve, reject) => spawn(cmd, args, { windowsHide: true })
    .on('error', reject)
    .on('exit', c => c === 0 ? resolve() : reject(new Error('unzip código ' + c))));
  // Primero el tar.exe que trae Windows 10/11: el paquete son ~16.600 ficheros y
  // Expand-Archive tardaba MINUTOS en ellos (30/09/2026, Antonio: «actualizo, pero le
  // costo mucho»; la pantalla parecia colgada). tar lo hace en ~8 s. Si no esta o
  // falla, se vuelve a PowerShell sobre una carpeta limpia.
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  let hecho = false;
  if (fs.existsSync(tar)) {
    try { await correr(tar, ['-xf', zipPath, '-C', upd]); hecho = fs.existsSync(path.join(upd, 'app', 'main.js')); } catch (_) {}
    if (!hecho) { try { fs.rmSync(path.join(upd, 'app'), { recursive: true, force: true }); } catch (_) {} }
  }
  if (!hecho) {
    await correr('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${ps(zipPath)}' -DestinationPath '${ps(upd)}' -Force`]);
  }
  if (!fs.existsSync(path.join(upd, 'app'))) throw new Error('el paquete no contiene la carpeta app.');
  // Y lo de dentro tiene que ser la version que dice la firma.
  let verDentro = '';
  try { verDentro = JSON.parse(fs.readFileSync(path.join(upd, 'app', 'package.json'), 'utf8')).version; } catch (_) {}
  if (verDentro !== verNueva) throw new Error('El paquete no es la versión anunciada; actualización rechazada por seguridad.');
  // 3) .bat que espera al cierre, cambia resources/app (con respaldo) y reinicia
  const bat = path.join(upd, 'apply.bat');
  const q = (p) => '"' + p + '"';
  fs.writeFileSync(bat, [
    '@echo off',
    'timeout /t 2 /nobreak >nul',
    ':wait',
    `tasklist /fi "imagename eq ${exeName}" | find /i "${exeName}" >nul && (timeout /t 1 /nobreak >nul & goto wait)`,
    // si el paquete nuevo está incompleto (p.ej. otra instancia limpió esta carpeta), NO tocar la app actual
    `if not exist ${q(path.join(upd, 'app', 'main.js'))} goto done`,
    `if exist ${q(path.join(resDir, 'app_old'))} rmdir /s /q ${q(path.join(resDir, 'app_old'))}`,
    `move ${q(path.join(resDir, 'app'))} ${q(path.join(resDir, 'app_old'))}`,
    `move ${q(path.join(upd, 'app'))} ${q(path.join(resDir, 'app'))}`,
    // verificar por FICHERO, no por carpeta (una app parcial también "existe"): si falta main.js, restaurar el respaldo
    `if exist ${q(path.join(resDir, 'app', 'main.js'))} ( rmdir /s /q ${q(path.join(resDir, 'app_old'))} ) else ( rmdir /s /q ${q(path.join(resDir, 'app'))} & move ${q(path.join(resDir, 'app_old'))} ${q(path.join(resDir, 'app'))} )`,
    ':done',
    `start "" ${q(exe)}`,
    `rmdir /s /q ${q(upd)}`
  ].join('\r\n'), 'latin1');
  // 4) lanzar el bat OCULTO (cmd detached ignora windowsHide y deja una consola negra a la vista;
  //    wscript con ventana 0 sí lo esconde de verdad) y cerrar la app
  const vbs = path.join(upd, 'apply.vbs');
  fs.writeFileSync(vbs, 'CreateObject("WScript.Shell").Run "cmd.exe /c ""' + bat + '""", 0, False\r\n', 'latin1');
  spawn('wscript.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  // Cierre en dos tiempos: quit educado y, si algo lo retiene (visto 2026-07-23: la app no se cerraba
  // y el bat esperaba eternamente), exit forzado — el bat necesita que el proceso MUERA para aplicar.
  setTimeout(() => { unlocked = null; app.quit(); setTimeout(() => { try { app.exit(0); } catch (_) {} }, 1500); }, 400);
  return { ok: true };
});
