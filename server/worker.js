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

export default {
  async fetch(req, rawEnv) {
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
    const path = new URL(req.url).pathname;
    try {
      if (path === "/ping") return json({ ok: true, clova: !!env.CLOVA_SECRET_KEY, whisper: !!env.AI, claude: !!env.ANTHROPIC_API_KEY, notion: !!env.NOTION_TOKEN });
      if (path === "/transcribe" && req.method === "POST") return json(await transcribe(req, env));
      if (path === "/whisper" && req.method === "POST") return json(await whisper(req, env));
      if (path === "/summarize" && req.method === "POST") return json(await summarize(await req.json(), env));
      if (path === "/notion" && req.method === "POST") return json(await saveNotion(await req.json(), env));
      return json({ error: "없는 주소예요." }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },
};

// ---------- CLOVA Speech: 화자 구분 받아쓰기 ----------
async function transcribe(req, env) {
  const form = await req.formData();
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
받아쓰기는 자동 음성 인식 결과라 사내 용어가 잘못 들린 곳이 있습니다. ${noSpeakers ? "이 받아쓰기에는 화자 구분이 없습니다. 말한 사람은 내용으로 짐작될 때만 밝히세요." : "줄 앞의 '이름:'은 화자 구분 결과입니다('참석자 1'처럼 이름이 없는 화자는 attendees에 넣지 마세요)."}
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
      max_tokens: 16000,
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
const rt = t => { const out = []; for (let i = 0; i < (t || "").length; i += 1900) out.push({ type: "text", text: { content: t.slice(i, i + 1900) } }); return out; };
const block = (kind, text, extra = {}) => ({ object: "block", type: kind, [kind]: { rich_text: rt(text), ...extra } });

function mdBlocks(md) {
  const out = [];
  for (const line of (md || "").split("\n")) {
    const s = line.trim();
    if (!s) continue;
    if (s.startsWith("### ")) out.push(block("heading_3", s.slice(4)));
    else if (/^#{1,2} /.test(s)) out.push(block("heading_2", s.replace(/^#+ /, "")));
    else if (s.startsWith("- [ ] ")) out.push(block("to_do", s.slice(6), { checked: false }));
    else if (/^[-*] /.test(s)) out.push(block("bulleted_list_item", s.slice(2)));
    else out.push(block("paragraph", s));
  }
  return out;
}

async function notion(env, method, path, body) {
  const r = await fetch("https://api.notion.com/v1" + path, {
    method,
    headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": "2025-09-03", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`Notion 오류 ${r.status}: ${data.message || ""}`);
  return data;
}

async function append(env, id, children) {
  let last;
  for (let i = 0; i < children.length; i += 100) last = await notion(env, "PATCH", `/blocks/${id}/children`, { children: children.slice(i, i + 100) });
  return last;
}

async function saveNotion({ summary: s, date, transcript, type, notes, people, source }, env) {
  const dues = s.action_items.map(a => a.due).filter(Boolean).sort();
  const props = {
    "회의명": { title: rt(s.title) },
    "날짜": { date: { start: date } },
    "요약": { rich_text: rt(s.one_line) },
    "참석자": { rich_text: rt(people || s.attendees.join(", ")) },
    "언어": { multi_select: s.languages.map(name => ({ name })) },
    "태그": { multi_select: s.tags.map(name => ({ name })) },
    "회의 유형": { select: { name: type || "대면" } },
    "녹음 출처": { select: { name: source === "whisper" ? "아이패드 앱(무료)" : "아이패드 앱(CLOVA)" } },
    "상태": { status: { name: "정리 중" } },
    "메모": { rich_text: s.unclear_terms.length ? rt("확인 필요 용어: " + s.unclear_terms.join(", ")) : [] },
  };
  if (dues.length) props["다음 기한"] = { date: { start: dues[0] } };

  const body = [block("heading_2", "액션 아이템")];
  for (const a of s.action_items) {
    const extra = [a.owner, a.due].filter(Boolean).join(" / ");
    body.push(block("to_do", a.task + (extra ? ` (${extra})` : ""), { checked: false }));
  }
  body.push(...mdBlocks(s.body_markdown));
  if (notes && notes.length) {
    body.push(block("heading_2", "회의 중 메모"));
    for (const n of notes) body.push(block("bulleted_list_item", `[${n.time}] ${n.star ? "★ " : ""}${n.text}`));
  }
  const page = await notion(env, "POST", "/pages", {
    parent: { type: "data_source_id", data_source_id: env.NOTION_DATA_SOURCE_ID },
    properties: props,
    children: body.slice(0, 100),
  });
  if (body.length > 100) await append(env, page.id, body.slice(100));

  // 받아쓰기 원문은 접어 두는 제목 안에
  const toggle = await append(env, page.id, [{ object: "block", type: "heading_2", heading_2: { rich_text: rt("받아쓰기 원문"), is_toggleable: true } }]);
  const chunks = []; let buf = "";
  for (const line of (transcript || "").split("\n")) {
    if (buf.length + line.length > 1800) { chunks.push(buf); buf = ""; }
    buf += line + "\n";
  }
  if (buf) chunks.push(buf);
  await append(env, toggle.results[0].id, chunks.map(c => block("paragraph", c.trim())));
  return { url: page.url };
}
