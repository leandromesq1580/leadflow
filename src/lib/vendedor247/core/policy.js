"use strict"
// Regras deterministicas: valem mesmo que o modelo erre. Texto do lead -> acao.
const STOP_EXACT = /^\s*["\u201c]?\s*(parar|pare|sair|stop|unsubscribe|baja|cancelar)\s*["\u201d]?\s*[.!]*\s*$/i
const STOP_PHRASE = /(n[aã]o quero mais (receber|mensagem)|me (tire|remova|exclua) d|para de (me )?(mandar|enviar|escrever)|pare de (me )?(mandar|enviar|escrever)|remove me|no more messages|do not contact|don'?t (contact|text|message) me|stop (texting|messaging|contacting)|dejen de|no me (escriban|manden|env[ií]en)|d[eé]jame en paz)/i
const HUMAN_RE = /(falar com (uma )?(pessoa|humano|algu[eé]m|o leandro|atendente)|quero (uma )?(pessoa|humano|atendente)|speak (to|with) (a |an )?(human|person|someone|real)|talk to (a )?(human|person|someone|real)|real person|hablar con (una )?(persona|humano|alguien)|persona real|me liga|call me)/i
const LEGAL_RE = /(contrato|cl[aá]usula|jur[ií]dic|advogad|processo judicial|processar|lgpd|reembolso|chargeback|contract|lawyer|attorney|lawsuit|sue you|legal(ly)?\b|refund|abogado|demanda)/i
const IRRITATED_RE = /(golpe|scam|spam|fraud|estelion|vou (te )?denunciar|report you|porra|merda|caralho|puta que|fuck|bullshit|stupid|idiot|imbecil|que saco|chega disso|me deixa em paz|leave me alone|vou bloquear|i('| a)m (going to )?block)/i
const PRICE_RE = /(pre[cç]o|quanto (custa|[eé]|cobra|fica|sai)|valor(es)?\b|mensalidade|investimento|how much|price|pricing|cost|\bfee\b|cu[aá]nto (cuesta|cobra|es|sale)|precio|tarifa)/i
const MEDIA_TYPES = new Set(["audio", "ptt", "image", "video", "document", "sticker", "location", "vcard", "multi_vcard"])

// Pontua cada idioma. "anuncio" (sem acento) existe em pt e es: nao conta para nenhum (so "anúncio" e pt).
function langScores(text) {
  const t = " " + String(text || "").toLowerCase().replace(/[^\p{L}\s]/gu, " ") + " "
  const score = words => words.reduce((n, w) => n + (t.includes(" " + w + " ") ? 1 : 0), 0)
  const pt = score(["você", "voce", "oi", "olá", "ola", "obrigado", "obrigada", "quero", "não", "nao", "sim", "para", "uma", "quando", "tenho", "trabalho", "bom", "boa", "dia", "tudo", "pode", "preciso", "meu", "minha", "anúncio", "empresa", "clínica", "clinica", "vendedor"])
  const es = score(["hola", "gracias", "quiero", "tengo", "negocio", "buenos", "buenas", "favor", "cuánto", "cuanto", "puedo", "necesito", "mi", "sí", "qué", "cómo", "como", "una", "estoy", "interesado", "interesada", "información", "informacion"])
  const en = score(["hi", "hello", "thanks", "thank", "you", "want", "the", "and", "have", "business", "company", "can", "how", "what", "yes", "please", "need", "my", "would", "i", "am", "we", "interested", "about", "more", "is", "are", "do"])
  return { pt, es, en }
}

/**
 * Idioma da mensagem. `current` = idioma ja firmado na conversa: so troca se outro idioma vencer com folga
 * (>= 2 palavras e mais que o atual); empate ou mensagem curta/ambigua MANTEM o atual. Sem `current`, empate = pt.
 */
function lang(text, current = null) {
  const s = langScores(text)
  const best = Math.max(s.pt, s.es, s.en)
  if (best === 0) return current || null
  if (current && s[current] !== undefined) {
    if (s[current] >= best) return current
    return best >= 2 ? Object.keys(s).find(k => s[k] === best && k !== current) : current
  }
  if (s.es === best && s.es > s.pt && s.es >= s.en) return "es"
  if (s.en === best && s.en > s.pt && s.en > s.es) return "en"
  return "pt"
}

/** Idioma de uma resposta do modelo, so quando e inequivoco (>= 3 palavras e 2 a mais que o esperado); senao null. */
function wrongLang(text, expected) {
  const s = langScores(text)
  const exp = L(expected)
  const best = Math.max(s.pt, s.es, s.en)
  const other = Object.keys(s).find(k => s[k] === best)
  return best >= 3 && other !== exp && best - s[exp] >= 2 ? other : null
}

const T = {
  stop: { pt: "Certo, não escrevo mais. Obrigada pelo tempo.", en: "Understood, I won't message you again. Thank you for your time.", es: "Entendido, no escribo más. Gracias por tu tiempo." },
  handoff: { pt: "Certo, o Leandro vai responder pessoalmente por aqui.", en: "Understood, Leandro will reply to you personally here.", es: "Entendido, Leandro te responderá personalmente por aquí." },
  price: { pt: "O investimento depende do tamanho da operação; o Leandro mostra as opções na demo.", en: "The investment depends on the size of the operation; Leandro walks through the options in the demo.", es: "La inversión depende del tamaño de la operación; Leandro muestra las opciones en la demo." },
  media: { pt: "Não consigo abrir áudio ou imagem por aqui. Pode me escrever em texto?", en: "I can't open audio or images here. Could you write it as text?", es: "No puedo abrir audios ni imágenes por aquí. ¿Puedes escribirme en texto?" },
  noCalendar: { pt: "Vou confirmar a agenda do Leandro e ele te responde por aqui com os horários.", en: "I'll check Leandro's calendar and he will reply here with available times.", es: "Voy a confirmar la agenda de Leandro y él te responde por aquí con los horarios." },
  followup1: { pt: "Oi, só passando para ver se ainda faz sentido conversarmos sobre a demo do Vendedor 24/7. Posso te passar horários?", en: "Hi, just checking in to see if a Vendedor 24/7 demo still makes sense. Can I send you some times?", es: "Hola, solo paso a ver si todavía te interesa la demo de Vendedor 24/7. ¿Te paso horarios?" },
  bookedThanks: { pt: "Combinado! Qualquer coisa é só avisar por aqui. Até a demo!", en: "Sounds good! Just let me know here if anything comes up. See you at the demo!", es: "¡Listo! Si surge algo, avísame por aquí. ¡Nos vemos en la demo!" },
  followup2: { pt: "Última mensagem por aqui: se quiser ver a demo de 30 min com o Leandro, é só responder. Obrigada!", en: "Last message from me: if you'd like the 30-minute demo with Leandro, just reply. Thank you!", es: "Último mensaje por aquí: si quieres ver la demo de 30 min con Leandro, solo responde. ¡Gracias!" },
}
const L = l => (l === "en" || l === "es" ? l : "pt")

/** Classifica a mensagem do lead ANTES do modelo. priceAsks = quantas vezes ja perguntou preco antes. */
function classify(text, { priceAsks = 0, type = "chat" } = {}) {
  const t = String(text || "").trim()
  if (MEDIA_TYPES.has(type) && !t) return { action: "media" }
  if (STOP_EXACT.test(t) || STOP_PHRASE.test(t)) return { action: "stop" }
  if (HUMAN_RE.test(t)) return { action: "handoff", motivo: "pediu_humano" }
  if (LEGAL_RE.test(t)) return { action: "handoff", motivo: "juridico_ou_contrato" }
  if (IRRITATED_RE.test(t)) return { action: "handoff", motivo: "irritado" }
  if (PRICE_RE.test(t)) return priceAsks >= 1 ? { action: "handoff", motivo: "preco_com_insistencia" } : { action: "price" }
  return { action: "llm" }
}

// Saida do modelo: o que NUNCA pode sair, mesmo que o modelo escreva.
const PRICE_OUT = /(\$\s?\d|US\$|R\$|\d[\d.,]*\s*(d[oó]lares?|dollars?|reais|usd|bucks)|\d+\s*\/\s*(m[eê]s|month|mo))/i
const GUARANTEE_OUT = /(garant(imos|o|ia|ido)\b|guarantee|garantizamos|100\s?%|sem risco|risk[- ]free)/i
const URL_OUT = /(https?:\/\/\S+|www\.\S+|wa\.me\S*)/ig
const AI_ID = /(\bIA\b|\bAI\b|intelig[eê]ncia artificial|artificial intelligence|inteligencia artificial|assistente virtual|virtual assistant)/i
const NUM_LEADS = /(\d[\d.,]*)\s*(leads?|clientes|customers|clients)/ig
// Verbo de RESULTADO/GARANTIA: numero junto dele e promessa do agente, mesmo que o lead tenha dito o numero antes.
const CLAIM_VERB = /(trouxe|trouxemos|trazemos|gerou|geramos|gerei|entreg(ou|amos)|conseguiu|conseguimos|brought|generated|delivered|produced|got (you|them)|traj(o|imos)|generamos|logramos|consegu[ií])/i
const USTED = /\busted(es)?\b/i
const digitsOf = v => String(v).replace(/\D/g, "")
/** Numeros que o PROPRIO lead escreveu (so digitos): repetir o que ele disse nao e inventar resultado. */
const numbersIn = text => new Set((String(text || "").match(/\d[\d.,]*/g) || []).map(digitsOf).filter(Boolean))

/**
 * leadText = o que o lead escreveu na conversa. Numero de leads/clientes >= 10 so passa se for o 165 autorizado
 * OU se o lead o escreveu E a frase nao o apresenta como resultado nosso (verbo de resultado perto do numero).
 */
function validateOutgoing(text, { first = false, allowedUrls = [], expectedLang = null, leadText = "" } = {}) {
  const problems = []
  const t = String(text || "").trim()
  if (expectedLang && t && wrongLang(t, expectedLang)) problems.push("idioma_errado")
  if (!t) problems.push("vazio")
  if (t.split(/\n+/).filter(Boolean).length > 3) problems.push("mais_de_3_linhas")
  if (t.length > 480) problems.push("muito_longo")
  if (PRICE_OUT.test(t)) problems.push("menciona_preco")
  if (GUARANTEE_OUT.test(t)) problems.push("promete_garantia")
  for (const u of t.match(URL_OUT) || []) {
    if (!allowedUrls.some(a => u.replace(/[).,]+$/, "") === a)) problems.push("url_nao_autorizada")
  }
  if (first && !AI_ID.test(t)) problems.push("nao_se_identificou_como_ia")
  if (expectedLang === "es" && USTED.test(t)) problems.push("trato_usted")
  const said = numbersIn(leadText)
  for (const m of t.matchAll(NUM_LEADS)) {
    const n = digitsOf(m[1])
    // 165 e a unica prova autorizada; numeros pequenos de pergunta ("quantos leads") nao sao claim.
    if (!n || Number(n) < 10 || n === "165") continue
    const near = t.slice(Math.max(0, m.index - 40), m.index + m[0].length + 25)
    if (!said.has(n) || CLAIM_VERB.test(near)) problems.push("numero_de_resultado_nao_autorizado")
  }
  return { ok: problems.length === 0, problems }
}

export { classify, validateOutgoing, lang, wrongLang, T, L, PRICE_RE }
