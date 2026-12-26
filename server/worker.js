// 회의 녹음 앱의 중계 서버 (Cloudflare Workers, 무료 요금제로 충분)
// 아이패드 앱 → 이 서버 → 받아쓰기(무료 Whisper 또는 CLOVA Speech) / Claude / Notion
// 키는 이 서버의 "비밀 변수"에만 저장되고 아이패드에는 남지 않아요.
//
// Cloudflare 대시보드 > Workers > 이 Worker > Settings > Variables and Secrets 에 추가:
//   APP_KEY            앱 비밀번호 (아무 긴 문자열. 아이패드 앱 설정에도 같은 값을 넣어요)
//   CLOVA_INVOKE_URL   CLOVA Speech 도메인 > 빌더 > 설정 > 연동 정보의 Invoke URL
//   CLOVA_SECRET_KEY   같은 화면의 Secret Key
//   ANTHROPIC_API_KEY  Claude API 키 (PC 도구 keys.txt 의 값과 같아요)
//   NOTION_TOKEN       Notion 연동 토큰 (PC 도구 keys.txt 의 값과 같아요)
//   NOTION_DATA_SOURCE_ID  회의록 데이터베이스의 data source ID (PC 도구 keys.txt 의 값과 같아요)
//   GLOSSARY           사내 용어집 (한 줄에 하나, "올바른 표기 = 잘못 들리는 표기") — 받아쓰기 힌트와 요약 교정에 쓰여요
//   TAGS               기존 Notion 태그 (쉼표로 구분)
//
// 무료 엔진(Whisper)을 쓰려면 Settings > Bindings 에 Workers AI 를 추가하고 이름을 AI 로 하세요.

const ALLOWED_ORIGINS = ["https://rainkissis.github.io"];

const VERSION = "2026-12-26";   // 앱이 이 값으로 서버 코드가 최신인지 확인해요

export default {
  async fetch(req, rawEnv, ctx) {
    // 대시보드에 붙여 넣을 때 앞뒤에 섞인 공백·줄바꿈을 없애요
    const env = Object.fromEntries(Object.entries(rawEnv).map(([k, v]) => [k, typeof v === "string" ? v.trim() : v]));
    const origin = req.headers.get("Origin") || "";
    const allowed = [...ALLOWED_ORIGINS, ...(env.EXTRA_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean)];
    const cors = {
      "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0],
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-App-Key",
      "Access-Control-Max-Age": "86400",
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });

    if (!env.APP_KEY || (req.headers.get("X-App-Key") || "").trim() !== env.APP_KEY) return json({ error: "앱 비밀번호가 맞지 않아요." }, 401);
    const url = new URL(req.url), path = url.pathname;
    // 오래 걸리는 일(긴 회의 요약, CLOVA)은 앱이 ?ka=1 을 붙이면 먼저 응답을 열고 10초마다 공백을 보내
    // 아이패드나 회사 네트워크가 "응답 없음"으로 연결을 끊지 않게 해요. 결과(또는 {error})는 맨 끝에 와요.
    const slow = work => {
      if (!url.searchParams.get("ka")) return work.then(json);
      const { readable, writable } = new TransformStream();
      const w = writable.getWriter(), enc = new TextEncoder(), say = s => w.write(enc.encode(s)).catch(() => {});
      say(" ");
      const tick = setInterval(() => say(" "), 10000);
      const done = work.then(d => JSON.stringify(d), e => JSON.stringify({ error: String(e.message || e) }))
        .then(s => { clearInterval(tick); return say(s); }).then(() => w.close()).catch(() => clearInterval(tick));
      if (ctx && ctx.waitUntil) ctx.waitUntil(done);
      return new Response(readable, { headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store, no-transform" } });
    };
    try {
      if (path === "/ping") return json({ ok: true, version: VERSION, clova: !!env.CLOVA_SECRET_KEY, whisper: !!env.AI, claude: !!env.ANTHROPIC_API_KEY, notion: !!env.NOTION_TOKEN });
      // 요청 내용은 응답을 열기 전에 다 읽어 둬야 해요 (Workers는 응답을 시작하면 요청을 더 못 읽어요)
      if (path === "/transcribe" && req.method === "POST") { const form = await req.formData(); return await slow(transcribe(form, env)); }
      if (path === "/whisper" && req.method === "POST") return json(await whisper(req, env));
      if (path === "/summarize" && req.method === "POST") { const body = await req.json(); return await slow(summarize(body, env)); }
      if (path === "/notion" && req.method === "POST") return json(await saveNotion(await req.json(), env));
      return json({ error: "없는 주소예요." }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },
};

// ---------- CLOVA Speech: 화자 구분 받아쓰기 ----------
async function transcribe(form, env) {
  const media = form.get("media");
  if (!media) throw new Error("녹음 파일이 없어요.");
  const opts = JSON.parse(form.get("options") || "{}");
  const diarization = { enable: true };
  const params = {
    language: opts.language || "ko-KR",
    completion: "sync",
    wordAlignment: false,
    fullText: true,
    noiseFiltering: true,
    diarization,
  };
  const boost = glossaryLines(env).map(l => l.split("=")[0].replace(/\(.*?\)/g, "").trim()).filter(w => w.replace(/\s/g, "").length >= 2);
  if (boost.length) params.boostings = [{ words: boost.join(","), weight: 2 }];  // 1음절 단어는 부스팅 불가

  const body = new FormData();
  body.append("media", media, media.name || "audio.m4a");
  body.append("params", JSON.stringify(params));  // 파일이 아니라 글자 필드로 보내야 CLOVA가 읽어요
  const r = await fetch(env.CLOVA_INVOKE_URL.replace(/\/$/, "") + "/recognizer/upload", {
    method: "POST", headers: { "X-CLOVASPEECH-API-KEY": env.CLOVA_SECRET_KEY }, body,
  });
  const text = await r.text();
  if (r.status === 401) throw new Error("CLOVA Secret Key가 맞지 않아요.");
  if (!r.ok) throw new Error(`CLOVA 오류 ${r.status}: ${text.slice(0, 300)}`);
  const data = JSON.parse(text);
  if (!["COMPLETED", "SUCCEEDED"].includes(data.result)) throw new Error(`CLOVA 받아쓰기 실패: ${data.result} ${data.message || ""}`);
  return {
    segments: (data.segments || []).map(s => ({
      start: s.start / 1000, end: s.end / 1000,
      speaker: String((s.speaker || s.diarization || {}).label || "1"),
      text: s.textEdited || s.text || "",
    })),
  };
}

// ---------- 무료 엔진: Cloudflare Workers AI Whisper (화자 구분 없음) ----------
// 아이패드가 녹음을 30초 안팎의 조각(16kHz WAV)으로 나눠 하나씩 보내요.
async function whisper(req, env) {
  if (!env.AI) throw new Error("무료 엔진이 아직 연결되지 않았어요. Cloudflare에서 Worker > Settings > Bindings에 Workers AI(이름 AI)를 추가해 주세요.");
  const form = await req.formData();
  const audio = form.get("audio");
  if (!audio) throw new Error("녹음 조각이 없어요.");
  const bytes = new Uint8Array(await audio.arrayBuffer());
  if (bytes.length > 8_000_000) throw new Error("녹음 조각이 너무 커요.");
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  const input = {
    audio: btoa(bin),
    task: "transcribe",
    vad_filter: true,                    // 말소리 없는 부분 건너뛰기
    condition_on_previous_text: false,   // 같은 말이 계속 반복되는 현상 줄이기
  };
  const lang = (form.get("language") || "ko").toString();
  if (lang !== "auto") input.language = lang;
  const words = glossaryLines(env).map(l => l.split("=")[0].replace(/\(.*?\)/g, "").trim()).filter(Boolean).slice(0, 60);
  if (words.length) input.initial_prompt = "회의 용어: " + words.join(", ");
  const secs = Math.max(0, (bytes.length - 44) / 32000);   // 16kHz 16bit 한 채널 WAV
  const read = r => {
    let segs = (r.segments || []).map(g => ({ start: +g.start || 0, end: +g.end || 0, text: (g.text || "").trim() })).filter(g => g.text);
    if (!segs.length && (r.text || "").trim()) segs = [{ start: 0, end: secs, text: r.text.trim() }];   // 구간 정보 없이 글만 온 경우
    return segs;
  };
  let segments = read(await env.AI.run("@cf/openai/whisper-large-v3-turbo", input)), retried = false;
  // 소리가 있는데 비어 오면 말소리 감지(VAD)를 끄고 한 번 더
  if (!segments.length && +(form.get("rms") || 0) > 0.003) {
    retried = true;
    segments = read(await env.AI.run("@cf/openai/whisper-large-v3-turbo", { ...input, vad_filter: false }));
  }
  return { segments, retried };
}

// ---------- Claude: 회의록 요약 ----------
const SUMMARY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "one_line", "languages", "tags", "attendees", "action_items", "body_markdown", "unclear_terms"],
  properties: {
    title: { type: "string" },
    one_line: { type: "string" },
    languages: { type: "array", items: { type: "string", enum: ["한국어", "영어"] } },
    tags: { type: "array", items: { type: "string" } },
    attendees: { type: "array", items: { type: "string" } },
    action_items: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["task", "owner", "due"],
        properties: { task: { type: "string" }, owner: { type: ["string", "null"] }, due: { type: ["string", "null"] } },
      },
    },
    body_markdown: { type: "string" },
    unclear_terms: { type: "array", items: { type: "string" } },
  },
};

function glossaryLines(env) {
  return (env.GLOSSARY || "").split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#"));
}

async function summarize({ transcript, date, noSpeakers }, env) {
  const glossary = glossaryLines(env).join("\n");
  const tags = (env.TAGS || "").split(",").map(t => t.trim()).filter(Boolean);
  const system = `당신은 한국 제조업 회사의 회의록 정리 담당입니다.
받아쓰기는 자동 음성 인식 결과라 사내 용어가 잘못 들린 곳이 있습니다. ${noSpeakers ? "이 받아쓰기에는 화자 구분이 없습니다. 말한 사람은 내용으로 짐작될 때만 밝히세요." : "줄 앞의 '이름:'은 화자 구분 결과입니다('참석자 1', '화자 1'처럼 이름이 없는 화자는 attendees에 넣지 마세요)."}
- 아래 용어집을 참고해 잘못 들린 용어를 바로잡으세요. 확신이 없으면 원문 뒤에 (?)를 붙이고 unclear_terms에 넣으세요.
- 잡담과 인사는 빼고, 결정 사항, 이슈, 수치, 일정 위주로 정리하세요. 누가 무엇을 말했는지 중요하면 이름을 밝히세요.
- '목요일' 같은 상대 날짜는 회의 날짜 기준으로 YYYY-MM-DD로 바꾸세요. action_items의 due도 YYYY-MM-DD, 없으면 null.
- 회의 중 메모(★는 중요 표시)가 있으면 그 부분을 비중 있게 다루세요.
- 받아쓰기에 없는 내용은 만들지 마세요.
- title은 짧은 회의명, one_line은 한두 줄 핵심 요약, body_markdown은 "## 소제목"과 "- 글머리표"로 주제별 정리.
- tags는 가능하면 기존 태그(${tags.join(", ")}) 중에서 고르세요.

용어집:
${glossary || ""}`;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2026-10-21", "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-opus-5-5",
      max_tokens: 32000,   // 상한일 뿐이고 실제로 쓴 만큼만 요금이 나와요 (2시간 회의도 끊기지 않게)
      output_config: { effort: "medium", format: { type: "json_schema", schema: SUMMARY_SCHEMA } },
      system,
      messages: [{ role: "user", content: `회의 날짜: ${date}\n\n받아쓰기:\n${transcript}` }],
    }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`Claude 오류 ${r.status}: ${(data.error && data.error.message) || ""}`);
  if (data.stop_reason === "refusal") throw new Error("Claude가 이 요청을 처리하지 않았어요.");
  if (data.stop_reason === "max_tokens") throw new Error("요약이 너무 길어 중간에 끊겼어요.");
  const text = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  return { summary: JSON.parse(text), usage: data.usage };
}

// ---------- Notion: 회의록 데이터베이스에 저장 ----------
// 무료 Notion은 블록 수에 평생 한도(5,000개)가 걸릴 수 있어서 블록을 적게 써요: 회의 하나에 10개 안팎.
// 긴 글은 한 문단 블록 안에 글 조각(1900자)을 최대 40개까지 묶어요.
// (Notion 한도: 글 조각 2000자, 조각 100개, 한 번에 500KB. 한글은 한 글자 3바이트라 40개 × 1900자 ≈ 230KB)
const MAX = 1900, PER_BLOCK = 40;
function cut(t) {   // 1900자씩 자르기 (이모지 같은 두 칸짜리 글자는 반으로 자르지 않아요)
  const out = []; t = String(t || "");
  for (let i = 0; i < t.length;) {
    let j = Math.min(t.length, i + MAX);
    if (j < t.length && /[\ud800-\udbff]/.test(t[j - 1])) j--;
    out.push(t.slice(i, j)); i = j;
  }
  return out;
}
const item = (content, bold) => ({ type: "text", text: { content }, ...(bold ? { annotations: { bold: true } } : {}) });
const rt = t => cut(t).slice(0, 100).map(c => item(c));
const block = (kind, rich, extra = {}) => ({ object: "block", type: kind, [kind]: { rich_text: typeof rich === "string" ? rt(rich) : rich, ...extra } });

// [{text, bold}] 줄들을 글 조각으로 묶어 문단 블록 몇 개로
function packed(lines) {
  const items = []; let cur = null;
  for (const { text, bold = false } of lines) for (const c of cut(text)) {
    if (cur && cur.bold === bold && cur.content.length + c.length <= MAX) cur.content += c;
    else items.push(cur = { content: c, bold });
  }
  const out = [];
  for (let i = 0; i < items.length; i += PER_BLOCK) out.push(block("paragraph", items.slice(i, i + PER_BLOCK).map(x => item(x.content, x.bold))));
  return out;
}

// 요약 본문(## 소제목, - 글머리표)을 굵은 소제목 + "• " 줄로
function mdLines(md) {
  const out = [];
  for (const line of (md || "").split("\n")) {
    const s = line.trim();
    if (!s) continue;
    const h = s.match(/^#{1,6}\s+(.+)$/);
    if (out.length) out.push({ text: h ? "\n\n" : "\n" });
    out.push(h ? { text: h[1].replace(/\*\*/g, ""), bold: true }
               : { text: s.replace(/^[-*]\s+(\[[ xX]\]\s+)?/, "• ").replace(/\*\*(.+?)\*\*/g, "$1") });
  }
  return out;
}

async function notion(env, method, path, body) {
  for (let tries = 0; ; tries++) {
    const r = await fetch("https://api.notion.com/v1" + path, {
      method,
      headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": "2025-09-03", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    // 너무 자주 보냈거나(429) 잠시 바쁠 때(503)는 처리되지 않은 요청이라 잠깐 쉬었다가 다시 보내요
    if ((r.status === 429 || r.status === 503) && tries < 3) {
      const wait = Math.min(10, +r.headers.get("Retry-After") || 2 ** tries);
      await new Promise(res => setTimeout(res, wait * 1000));
      continue;
    }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Notion 오류 ${r.status}: ${data.message || ""}`);
    return data;
  }
}

async function append(env, id, children) {
  let last;
  for (let i = 0; i < children.length; i += 100) last = await notion(env, "PATCH", `/blocks/${id}/children`, { children: children.slice(i, i + 100) });
  return last;
}

const isDate = d => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d));
const SOURCES = { whisper: "아이패드 앱(무료)", clova: "아이패드 앱(CLOVA)" };

async function saveNotion({ summary: s, date, transcript, type, notes, people, source }, env) {
  const actions = s.action_items || [];
  const dues = actions.map(a => a.due).filter(isDate).sort();
  const props = {
    "회의명": { title: rt(s.title || "회의") },
    "요약": { rich_text: rt(s.one_line) },
    "참석자": { rich_text: rt(people || (s.attendees || []).join(", ")) },
    "언어": { multi_select: (s.languages || []).map(name => ({ name })) },
    "태그": { multi_select: (s.tags || []).map(name => ({ name: String(name).replace(/,/g, " ").slice(0, 100) })) },
    "회의 유형": { select: { name: type || "대면" } },
    // 받아쓴 곳: 앱 녹음이면 엔진, 붙여 넣은 대본이면 다글로/클로바노트 등 (없는 선택지는 Notion이 새로 만들어요)
    "녹음 출처": { select: { name: (SOURCES[source] || String(source || "기타")).replace(/,/g, " ").slice(0, 100) } },
    "상태": { status: { name: "정리 중" } },
    "메모": { rich_text: (s.unclear_terms || []).length ? rt("확인 필요 용어: " + s.unclear_terms.join(", ")) : [] },
  };
  if (isDate(date)) props["날짜"] = { date: { start: date } };
  if (dues.length) props["다음 기한"] = { date: { start: dues[0] } };

  const body = [];
  if (actions.length) {
    body.push(block("heading_2", "액션 아이템"));
    for (const a of actions) {
      const extra = [a.owner, a.due].filter(Boolean).join(" / ");
      body.push(block("to_do", a.task + (extra ? ` (${extra})` : ""), { checked: false }));
    }
  }
  body.push(block("heading_2", "회의 내용"), ...packed(mdLines(s.body_markdown)));
  if (notes && notes.length) {
    body.push(block("heading_2", "회의 중 메모"),
      ...packed(notes.map((n, i) => ({ text: (i ? "\n" : "") + (n.time ? `[${n.time}] ` : "") + (n.star ? "★ " : "") + n.text }))));
  }
  const page = await notion(env, "POST", "/pages", {
    parent: { type: "data_source_id", data_source_id: env.NOTION_DATA_SOURCE_ID },
    properties: props,
    children: body.slice(0, 100),
  });
  if (body.length > 100) await append(env, page.id, body.slice(100));

  // 받아쓰기 원문은 접어 두는 제목 안에. 페이지는 이미 만들어졌으니, 여기서 실패하면 페이지 주소와 함께 알려만 줘요
  // (다시 저장을 눌러 같은 회의록이 두 개 생기지 않게).
  try {
    const toggle = await append(env, page.id, [{ object: "block", type: "heading_2", heading_2: { rich_text: rt("받아쓰기 원문"), is_toggleable: true } }]);
    const lines = (transcript || "").split("\n").map((l, i) => ({ text: (i ? "\n" : "") + l }));
    for (const b of packed(lines)) await notion(env, "PATCH", `/blocks/${toggle.results[0].id}/children`, { children: [b] });
  } catch (e) {
    return { url: page.url, warn: `받아쓰기 원문은 다 넣지 못했어요 (${e.message}). 원문은 앱에 남아 있어요.` };
  }
  return { url: page.url };
}
