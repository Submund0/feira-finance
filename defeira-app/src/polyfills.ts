// O @solana/web3.js e o spl-token usam Buffer, que não existe no navegador.
import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;
