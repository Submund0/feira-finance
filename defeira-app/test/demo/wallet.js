/*
 * Carteira simulada para o modo demonstração (Wallet Standard), injetada pelo Playwright com
 * context.add_init_script. Registra a "Carteira Demo" na rede solana:devnet e assina de verdade
 * (Ed25519 do WebCrypto) com um par de chaves FIXO, gerado só para esta demonstração: não é uma
 * chave real, não tem nada na rede de verdade e não deve ser usada fora do servidor de demo.
 *
 * O servidor (test/demo/server.ts) lê DEMO_SEED_HEX daqui para dar saldos a esta carteira na LiteSVM.
 */
(function () {
  "use strict";
  var DEMO_SEED_HEX = "c4253d63001438499eb5ba2ac348b09121bb2810c6bc84aa63101f6c1ef30bb6";
  var DEMO_ADDRESS = "E6NW68Yk6Dk3u3VFKDJptvSkLTod8Qnyu4SwMK6e9ou1";
  var DEMO_PUBKEY_HEX = "c288255c4f5fe742393c0f778a2d12dcd075964b25f855b1451ad2a0bfc61770";
  var CHAINS = ["solana:devnet"];

  var hex = function (h) { var b = new Uint8Array(h.length / 2); for (var i = 0; i < b.length; i++) b[i] = parseInt(h.substr(i * 2, 2), 16); return b; };
  var pub = hex(DEMO_PUBKEY_HEX);

  // Chave privada Ed25519 em PKCS#8 (prefixo fixo + semente de 32 bytes)
  var keyPromise = null;
  function key() {
    if (!keyPromise) {
      var pkcs8 = new Uint8Array(48);
      pkcs8.set(hex("302e020100300506032b657004220420"), 0);
      pkcs8.set(hex(DEMO_SEED_HEX), 16);
      keyPromise = crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
    }
    return keyPromise;
  }

  function shortvec(bytes, o) {
    var len = 0, size = 0;
    for (;;) { var b = bytes[o + size]; len |= (b & 0x7f) << (size * 7); size++; if ((b & 0x80) === 0) break; }
    return [len, size];
  }

  /** Assina a transação (bytes no formato da rede) no lugar da assinatura desta carteira. */
  async function signTx(tx) {
    var bytes = new Uint8Array(tx);
    var sv = shortvec(bytes, 0), nSig = sv[0], msgStart = sv[1] + nSig * 64;
    var msg = bytes.subarray(msgStart);
    var o = (msg[0] & 0x80) ? 1 : 0;
    var nReq = msg[o];
    o += 3;
    var kv = shortvec(msg, o), nKeys = kv[0];
    o += kv[1];
    var idx = -1;
    for (var i = 0; i < nKeys && i < nReq; i++) {
      var ok = true;
      for (var j = 0; j < 32; j++) if (msg[o + i * 32 + j] !== pub[j]) { ok = false; break; }
      if (ok) { idx = i; break; }
    }
    if (idx < 0) throw new Error("Carteira Demo: esta transação não pede a assinatura da carteira.");
    var sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, await key(), msg));
    var out = new Uint8Array(bytes);
    out.set(sig, sv[1] + idx * 64);
    return out;
  }

  var listeners = { change: [] };
  var emit = function (ev, props) { (listeners[ev] || []).slice().forEach(function (l) { try { l(props); } catch (e) { console.warn(e); } }); };

  var account = Object.freeze({
    address: DEMO_ADDRESS,
    publicKey: pub,
    chains: CHAINS,
    features: ["solana:signTransaction", "solana:signMessage"],
    label: "Carteira Demo",
  });

  var ICON = "data:image/svg+xml;base64," + btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1f7a4d"/>' +
    '<text x="32" y="42" font-family="Arial,sans-serif" font-size="30" font-weight="700" fill="#fff" text-anchor="middle">D</text></svg>');

  var wallet = {
    version: "1.0.0",
    name: "Carteira Demo",
    icon: ICON,
    chains: CHAINS,
    accounts: [],
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async function () {
          if (!wallet.accounts.length) { wallet.accounts = [account]; emit("change", { accounts: wallet.accounts }); }
          return { accounts: wallet.accounts };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async function () { wallet.accounts = []; emit("change", { accounts: wallet.accounts }); },
      },
      "standard:events": {
        version: "1.0.0",
        on: function (ev, l) {
          (listeners[ev] = listeners[ev] || []).push(l);
          return function () { listeners[ev] = listeners[ev].filter(function (x) { return x !== l; }); };
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async function () {
          var inputs = Array.prototype.slice.call(arguments);
          var out = [];
          for (var i = 0; i < inputs.length; i++) out.push({ signedTransaction: await signTx(inputs[i].transaction) });
          return out;
        },
      },
      "solana:signMessage": {
        version: "1.0.0",
        signMessage: async function () {
          var inputs = Array.prototype.slice.call(arguments);
          var out = [];
          for (var i = 0; i < inputs.length; i++) {
            var m = inputs[i].message;
            out.push({ signedMessage: m, signature: new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, await key(), m)) });
          }
          return out;
        },
      },
    },
  };

  // Protocolo de registro do Wallet Standard (sem depender de biblioteca)
  var callback = function (api) { api.register(wallet); };
  try {
    var ev = new CustomEvent("wallet-standard:register-wallet", { detail: callback });
    window.dispatchEvent(ev);
  } catch (e) { console.warn("Carteira Demo: falha ao registrar", e); }
  try { window.addEventListener("wallet-standard:app-ready", function (e) { callback(e.detail); }); }
  catch (e) { console.warn("Carteira Demo: falha ao registrar", e); }
})();
