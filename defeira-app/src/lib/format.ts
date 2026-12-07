/** Formatação e leitura de valores (pt-BR ou en-US, conforme o idioma), sempre em bigint para não perder precisão. */
import { isEn, loc } from "./i18n";

export function fmt(units: bigint, decimals: number, maxFrac = 6): string {
  const neg = units < 0n;
  const v = neg ? -units : units;
  const base = 10n ** BigInt(decimals);
  const int = v / base;
  let frac = (v % base).toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "");
  const en = isEn();
  const intStr = int.toString().replace(/\B(?=(\d{3})+(?!\d))/g, en ? "," : ".");
  if (frac) frac = (en ? "." : ",") + frac;
  return (neg ? "-" : "") + intStr + frac;
}

/** Em português aceita "1.234,56", "1234,56" ou "1234.56"; em inglês, "1,234.56" ou "1234.56".
 *  Devolve null se inválido. */
export function parseAmount(input: string, decimals: number): bigint | null {
  let s = input.trim().replace(/\s/g, "");
  if (!s) return null;
  if (isEn() && (s.includes(".") || /^\d{1,3}(,\d{3})+$/.test(s))) s = s.replace(/,/g, ""); // "1,234.56" ou "1,234"
  else if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");                     // "1.234,56", "1,5"
  if (!/^\d*\.?\d*$/.test(s) || s === ".") return null;
  const [i, f = ""] = s.split(".");
  if (f.length > decimals) return null;
  return BigInt(i || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

export const pct = (x: number, digits = 2) =>
  (x * 100).toLocaleString(loc(), { minimumFractionDigits: digits, maximumFractionDigits: digits }) + "%";

export const num = (x: number, digits = 4) =>
  x.toLocaleString(loc(), { minimumFractionDigits: digits, maximumFractionDigits: digits });

export const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;

/** Valor para pôr num campo de digitação: sem separador de milhar, com a vírgula (pt) ou o ponto (en). */
export const fmtInput = (units: bigint, decimals: number, maxFrac = decimals) =>
  fmt(units, decimals, maxFrac).replace(isEn() ? /,/g : /\./g, "");

/** "0,00" ou "0.00". */
export const zero = () => (isEn() ? "0.00" : "0,00");
