// Carrega um módulo do servidor dentro do handler: se a importação falhar na Vercel, a resposta mostra
// o motivo (sem segredos) em vez de um "FUNCTION_INVOCATION_FAILED" mudo.
export async function load(importer, res) {
  try {
    return await importer();
  } catch (e) {
    console.error("falha ao carregar o módulo do servidor", e);
    res.statusCode = 500;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: "O servidor não conseguiu carregar este módulo.", detail: String(e?.message ?? e).replace(/https?:\/\/\S+/g, "[url]").slice(0, 400) }));
    return null;
  }
}
