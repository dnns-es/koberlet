// Koberlet - Copyright 2026 DNNS.es (Oberluss)
// SPDX-License-Identifier: Apache-2.0

// EVM (Ethereum y compatibles): saldo del nativo + ERC-20, y envío. ethers v6. La misma dirección vale en todas.
const { ethers } = require('ethers');
const nodo = require('./evmnodo');   // proveedor con tope de grupo + espera de recibo sin escanear bloques

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function transfer(address to, uint256 amount) returns (bool)'
];
// Un provider por RPC, reutilizado. Dos motivos, y los dos han dado la cara:
// - crear uno nuevo en cada consulta obliga a ethers a redescubrir la red cada vez;
// - sin `staticNetwork`, ethers v6 lanza una peticion de deteccion de red ANTES de cada
//   llamada. Contra un RPC publico con limite de peticiones esa deteccion falla con
//   "could not detect network" y se lleva por delante la consulta entera de saldos, que
//   es la diferencia entre ver tu saldo y ver un cartel de "sin conexion".
const _providers = new Map();
const provider = (rpc) => {
  let p = _providers.get(rpc);
  if (!p) { p = nodo.proveedor(rpc, { staticNetwork: true }); _providers.set(rpc, p); }
  return p;
};

// Tira el provider de un RPC (tras un fallo, o si el usuario cambia de nodo).
const olvidar = (rpc) => {
  const p = _providers.get(rpc);
  if (!p) return;
  _providers.delete(rpc);
  try { p.destroy && p.destroy(); } catch (_) { /* ya estaba muerto */ }
};

// LOS DECIMALES DE UN TOKEN NO CAMBIAN NUNCA: estan puestos en el contrato al desplegarlo y
// no hay forma de moverlos. Preguntarlos en cada lectura de saldos era DOBLAR las peticiones
// de tokens -balanceOf y decimals, cartera por cartera, red por red- contra un nodo gratis que
// cuenta por IP. Se preguntan una vez por contrato y ya no se vuelve a preguntar (19-12-2026).
// La clave lleva la chainId delante porque la misma direccion 0x es otro contrato en otra red.
const _decimales = new Map();
async function decimalesDe(c, clave) {
  if (_decimales.has(clave)) return _decimales.get(clave);
  const d = Number(await c.decimals());
  _decimales.set(clave, d);
  return d;
}

// Saldos en UNA red EVM: { native:number, tokens:[{symbol,address,amount}] }
async function getBalances(address, { rpc, tokens, chainId }) {
  const pr = provider(rpc);
  const out = { native: 0, tokens: [] };
  try {
    out.native = Number(ethers.formatEther(await pr.getBalance(address)));
  } catch (e) {
    // Un provider que no ha llegado ni a arrancar se queda reintentando la deteccion de red
    // en segundo plano indefinidamente. Si la consulta falla se tira y la proxima vez se crea
    // uno limpio: mejor pagar el arranque otra vez que dejar un zombie latiendo cada segundo.
    olvidar(rpc);
    throw e;
  }
  // Los tokens, TODOS A LA VEZ. Uno detras de otro era un viaje al nodo por token; lanzados
  // juntos, ethers los mete en el mismo envio (de tres en tres, que es lo que aguanta el peor
  // de los nodos) y con tres tokens pasan de seis peticiones a una. Un token ilegible sigue
  // sin tumbar a los demas: cada uno atrapa lo suyo.
  const leidos = await Promise.all((tokens || []).map(async (t) => {
    try {
      const c = new ethers.Contract(t.address, ERC20_ABI, pr);
      const clave = (chainId || '?') + ':' + String(t.address).toLowerCase();
      const [bal, dec] = await Promise.all([c.balanceOf(address), decimalesDe(c, clave)]);
      const amount = Number(ethers.formatUnits(bal, dec));
      return amount > 0 ? { symbol: t.symbol, address: t.address, amount } : null;
    } catch (_) { return null; /* token ilegible en esta red */ }
  }));
  out.tokens = leidos.filter(Boolean);
  return out;
}

async function sendNative({ rpc, secretHex, to, amount }) {
  const w = new ethers.Wallet('0x' + secretHex.replace(/^0x/, ''), provider(rpc));
  const tx = await w.sendTransaction({ to, value: ethers.parseEther(String(amount)) });
  return { hash: tx.hash };
}
async function sendToken({ rpc, secretHex, token, to, amount }) {
  const w = new ethers.Wallet('0x' + secretHex.replace(/^0x/, ''), provider(rpc));
  const c = new ethers.Contract(token, ERC20_ABI, w);
  const dec = await c.decimals();
  const tx = await c.transfer(to, ethers.parseUnits(String(amount), dec));
  return { hash: tx.hash };
}

module.exports = { getBalances, sendNative, sendToken };
