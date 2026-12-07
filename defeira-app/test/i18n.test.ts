// Formatos de número em pt e en: o que a pessoa digita vira o valor certo nos dois idiomas.
(globalThis as any).window = { location: { search: "" }, localStorage: { getItem: () => null, setItem() {} } };
(globalThis as any).document = { documentElement: {} };
const { parseAmount, fmt, fmtInput } = await import("../src/lib/format");
const { setLang, tr } = await import("../src/lib/i18n");
let fails = 0;
const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) { fails++; console.log("✗", m, a, "≠", b); } else console.log("✓", m); };
setLang("pt");
eq(parseAmount("1.234,56", 6), 1234560000n, "pt 1.234,56");
eq(parseAmount("1,5", 6), 1500000n, "pt 1,5");
eq(fmt(1234560000n, 6, 2), "1.234,56", "pt fmt");
eq(fmtInput(1234560000n, 6, 2), "1234,56", "pt campo");
eq(tr("Sim", "Yes"), "Sim", "pt tr");
setLang("en");
eq(parseAmount("1,234.56", 6), 1234560000n, "en 1,234.56");
eq(parseAmount("1.5", 6), 1500000n, "en 1.5");
eq(parseAmount("1,234", 6), 1234000000n, "en 1,234");
eq(parseAmount("1,5", 6), 1500000n, "en 1,5 (vírgula decimal)");
eq(fmt(1234560000n, 6, 2), "1,234.56", "en fmt");
eq(fmtInput(1234560000n, 6, 2), "1234.56", "en campo");
eq(parseAmount(fmtInput(1234560000n, 6, 6), 6), 1234560000n, "en ida e volta");
eq(tr("Sim", "Yes"), "Yes", "en tr");
if (fails) { console.log(`${fails} falha(s)`); process.exit(1); }
console.log("i18n ok");
