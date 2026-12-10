// 매일 아침 자동 실행되는 블로그 오토파일럿
// 1) 구글 서치콘솔에서 "노출은 많은데 클릭이 거의 없는 검색어"를 찾고
// 2) Claude가 그 검색어 전용 안내글을 쓰고
// 3) 방문자가 많은 기존 글에서 새 글로 링크를 걸고
// 4) 정적 페이지를 다시 생성합니다. (커밋·푸시는 GitHub Actions가 함)
//
// 사용법
//   [Claude Code 모드 — Pro 구독, API 키 불필요]
//   node _autopilot/run.mjs --brief            # 오늘의 검색어 + 작성 지침 출력 → Claude가 글 JSON 작성
//   node _autopilot/run.mjs --publish post.json # 그 JSON을 검증·내부링크·발행
//   [API 모드]
//   node _autopilot/run.mjs                    # 자동 (서치콘솔 → 없으면 예비 키워드)
//   node _autopilot/run.mjs --keyword "무빈소 장례 비용"   # 키워드 직접 지정
//   node _autopilot/run.mjs --dry-run          # 어떤 키워드를 고를지만 보기 (글 안 씀)
//   node _autopilot/run.mjs --report           # 서치콘솔 빈칸 검색어 상위 20개 출력
//   --gsc-file gsc.json                        # Windsor.ai(MCP)로 받은 서치콘솔 데이터 사용 (--brief/--seo-report와 함께)
//   node _autopilot/run.mjs --seo-report --gsc-file gsc.json   # 새 글 후보 + 개선할 기존 글
//   node _autopilot/run.mjs --refresh <slug>   # 기존 글 보강 후 검사·수정일 기록·재생성
//
// 필요한 환경변수 (GitHub → Settings → Secrets and variables → Actions)
//   ANTHROPIC_API_KEY          (필수) Claude API 키
//   GSC_SERVICE_ACCOUNT_JSON   (선택) 서치콘솔 읽기용 서비스계정 JSON 전체
//   GSC_SITE_URL               (선택) 기본값 sc-domain:ecl.ai.kr  (URL 접두어 속성이면 https://ecl.ai.kr/)
//   CLAUDE_MODEL               (선택) 기본값 claude-sonnet-5-5
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, loadPosts, renderAll, sanitize, textLength, overlap, POSTS_DIR, ROOT } from './render.mjs';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const env = process.env;
const LOG_FILE = path.join(ROOT, '_guide', 'log.json');
const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // KST
const daysAgo = (n) => new Date(Date.now() + 9 * 3600e3 - n * 86400e3).toISOString().slice(0, 10);
const norm = (s) => String(s).toLowerCase().replace(/[\s\-·,.?!'"()]/g, '');
const tokens = (s) => String(s).toLowerCase().split(/[\s,·]+/).filter((t) => t.length >= 2);

// ---------------- Google Search Console ----------------
async function gscToken() {
  const sa = JSON.parse(env.GSC_SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/webmasters.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key).toString('base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
  });
  const j = await res.json();
  if (!j.access_token) throw new Error('서치콘솔 인증 실패: ' + JSON.stringify(j));
  return j.access_token;
}

async function gscQuery(token, dimensions, rowLimit = 5000) {
  const site = env.GSC_SITE_URL || 'sc-domain:ecl.ai.kr';
  const lb = config.gsc.lookbackDays;
  const res = await fetch(`https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(site)}/searchAnalytics/query`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    // 서치콘솔 데이터는 2~3일 늦게 들어오므로 3일 전까지만 조회
    body: JSON.stringify({ startDate: daysAgo(lb + 3), endDate: daysAgo(3), dimensions, rowLimit, dataState: 'final' }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`서치콘솔 조회 실패 (${site}): ${j.error.message}`);
  return j.rows || [];
}

const REGIONS = config.regionTokens || [];
const regionsOf = (s) => REGIONS.filter((r) => String(s).includes(r)).map((r) => r.replace(/시$/, ''));
function isCovered(query, posts) {
  const q = norm(query);
  const qt = tokens(query);
  const qr = new Set(regionsOf(query));
  for (const p of posts) {
    for (const k of [p.keyword, ...(p.keywords || [])].filter(Boolean)) {
      if (norm(k) === q) return p.slug;
      // 지역이 다르면 다른 검색어로 본다 (예: '후불제 상조' vs '파주 후불제 상조')
      const kr = new Set(regionsOf(k));
      if (qr.size !== kr.size || [...qr].some((r) => !kr.has(r))) continue;
      const kt = tokens(k);
      const inter = qt.filter((t) => kt.includes(t)).length;
      const union = new Set([...qt, ...kt]).size;
      if (union && inter / union >= 0.6) return p.slug;
    }
  }
  return null;
}

/** 노출은 많은데 클릭이 거의 없는 검색어 = 빈칸 */
function findGaps(rows, posts) {
  const g = config.gsc;
  const byQuery = new Map();
  for (const r of rows) {
    const [query] = r.keys;
    const a = byQuery.get(query) || { query, impressions: 0, clicks: 0, posSum: 0 };
    a.impressions += r.impressions;
    a.clicks += r.clicks;
    a.posSum += r.position * r.impressions;
    byQuery.set(query, a);
  }
  return [...byQuery.values()]
    .map((a) => ({ ...a, ctr: a.clicks / a.impressions, position: a.posSum / a.impressions }))
    .filter(
      (a) =>
        a.impressions >= g.minImpressions &&
        a.ctr <= g.maxCtr &&
        a.position >= g.minPosition &&
        a.position <= g.maxPosition &&
        !g.excludeContains.some((x) => a.query.includes(x)) &&
        !isCovered(a.query, posts)
    )
    // 노출이 많을수록, 순위가 2페이지 근처일수록 기회가 큼
    .map((a) => ({ ...a, score: a.impressions * (1 - a.ctr) * (a.position <= 20 ? 1.2 : 0.8) }))
    .sort((x, y) => y.score - x.score);
}


/** Windsor.ai(MCP)로 받은 서치콘솔 데이터 파일 → API rows 형식으로 변환
 *  파일: [{"query","pagepath"|"page","clicks","impressions","position"}...] 또는 {data:[...]} */
function loadGscFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const arr = Array.isArray(raw) ? raw : raw.data || raw.rows || [];
  const pageTotals = new Map(); // query 없이 page만 있는 행 = 글별 전체 노출(익명 검색어 포함)
  for (const r of arr) if (r && !r.query && (r.page || r.pagepath)) pageTotals.set(slugOfPage(r.page || r.pagepath), { impressions: +r.impressions || 0, clicks: +r.clicks || 0, position: +r.position || 0 });
  const rows = arr
    .filter((r) => r && r.query)
    .map((r) => ({
      keys: [String(r.query), r.page || (r.pagepath ? config.site.origin + r.pagepath : '')],
      clicks: +r.clicks || 0,
      impressions: +r.impressions || 0,
      position: +r.position || 0,
    }));
  return { rows, pageTotals };
}
const slugOfPage = (u) => {
  const m = String(u || '').match(new RegExp(config.site.guidePath.replace('/', '\\/') + '\\/([a-z0-9-]+)'));
  return m ? m[1] : null;
};

/** 이미 노출은 되는데 클릭이 적은 기존 글 = 제목·설명·본문 보강 대상 */
function findRefresh(rows, posts, pageTotals = new Map()) {
  const g = config.gsc;
  const minImp = g.refreshMinImpressions ?? 100, maxCtr = g.refreshMaxCtr ?? 0.03, cool = g.refreshCooldownDays ?? 21;
  const byPage = new Map();
  for (const r of rows) {
    const slug = slugOfPage(r.keys[1]);
    if (!slug) continue;
    const a = byPage.get(slug) || { slug, impressions: 0, clicks: 0, posSum: 0, queries: [] };
    a.impressions += r.impressions; a.clicks += r.clicks; a.posSum += r.position * r.impressions;
    a.queries.push({ query: r.keys[0], impressions: r.impressions, clicks: r.clicks, position: r.position });
    byPage.set(slug, a);
  }
  for (const [slug, t] of pageTotals) if (slug && !byPage.has(slug)) byPage.set(slug, { slug, impressions: 0, clicks: 0, posSum: 0, queries: [] });
  for (const a of byPage.values()) {
    const t = pageTotals.get(a.slug);
    if (t && t.impressions > a.impressions) { a.impressions = t.impressions; a.clicks = t.clicks; a.posSum = t.position * t.impressions; }
  }
  const cutoff = daysAgo(cool);
  return [...byPage.values()]
    .map((a) => ({ ...a, ctr: a.impressions ? a.clicks / a.impressions : 0, position: a.impressions ? a.posSum / a.impressions : 0, post: posts.find((p) => p.slug === a.slug) }))
    .filter((a) => a.post && a.impressions >= minImp && a.ctr <= maxCtr && a.position >= 2 && a.position <= 20)
    // 최근에 보강한 글(쿨다운)과 막 발행한 글(7일 미만)은 결과를 더 지켜본다
    .filter((a) => (!a.post.updatedAt || a.post.updatedAt < cutoff) && (a.post.publishedAt || '') < daysAgo(7))
    .map((a) => ({ ...a, queries: a.queries.sort((x, y) => y.impressions - x.impressions).slice(0, 12) }))
    .sort((x, y) => y.impressions - x.impressions);
}

function refreshBrief(c) {
  const p = c.post;
  return `=== [추가 과제] 기존 글 클릭률 개선: ${p.slug} ===
구글에서 최근 ${config.gsc.lookbackDays}일 ${c.impressions}번 노출됐지만 클릭 ${c.clicks}번(클릭률 ${(c.ctr * 100).toFixed(1)}%, 평균 ${c.position.toFixed(1)}위)입니다.
검색 결과에 보이는 제목·설명이 검색한 사람의 질문과 맞지 않거나, 본문이 그 질문에 바로 답하지 않는다는 뜻입니다.

현재 제목: ${p.title}
현재 설명: ${p.description}
이 글로 노출된 검색어(노출 / 평균 순위):
${c.queries.map((q) => `  - ${q.query} (${q.impressions} / ${q.position.toFixed(1)}위)`).join('\n')}

할 일 (_guide/posts/${p.slug}.json 을 직접 수정):
1. 제목(45자 이내): 노출이 가장 많은 검색어 표현을 앞쪽에 넣고, 검색한 사람이 "내 질문의 답이 여기 있다"고 느끼게 구체적으로(숫자·시간·날짜 등). 낚시성 금지.
2. 설명(description, 80~150자): 위 검색어 2~3개가 자연스럽게 들어가게, 글에서 얻을 수 있는 답을 요약.
3. 본문: 위 검색어 중 지금 본문이 바로 답하지 못하는 질문이 있으면 기존 섹션에 문단·표를 보강하거나 섹션 1개를 추가하고, FAQ에 1~2개 추가. 사실은 WebSearch로 확인하고, 확실하지 않은 숫자는 쓰지 않습니다.
4. slug·publishedAt·cover는 바꾸지 않습니다. 저장 후 \`node _autopilot/run.mjs --refresh ${p.slug}\` 실행.`;
}

// ---------------- Claude ----------------
async function claude(system, user) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: env.CLAUDE_MODEL || 'claude-sonnet-5-5', max_tokens: 12000, system, messages: [{ role: 'user', content: user }] }),
  });
  const j = await res.json();
  if (j.error) throw new Error('Claude API 오류: ' + j.error.message);
  return j.content.map((c) => c.text || '').join('');
}

function writerPrompt(posts) {
  const S = config.site;
  return `당신은 ${S.brand}(${S.origin})의 "${S.guideTitle}" 전속 작가입니다. 장례·상조·요양을 처음 겪는 50~70대 자녀 세대가 검색으로 들어와 읽는 글을 씁니다.

[회사 정보 — 이 범위 안에서만 회사를 언급]
${config.businessFacts.map((f) => '- ' + f).join('\n')}

[글쓰기 원칙]
1. 검색한 사람의 질문에 첫 섹션에서 바로 답한다. 서론·인사말 금지.
2. 따뜻하지만 군더더기 없는 존댓말. 어려운 장례 용어는 괄호로 풀어 쓴다.
3. 사실 정확성이 최우선이다. 확실하지 않은 금액·통계·법 조항 번호·기관 연락처는 쓰지 않는다. 비용은 "지역·장례식장에 따라 다르다"처럼 범위나 구조로 설명하고, 제도·기한은 확실히 아는 것만 쓰고 "기관에서 최신 기준 확인"을 권한다.
4. 의료·법률 판단은 단정하지 않고 전문가 확인을 권한다. 다른 상조회사·장례식장을 비방하지 않는다.
5. 회사 홍보는 자연스럽게 1~2번만. 과장 표현(최고, 최저가, 100% 등) 금지.
6. 독자가 읽다가 "그래서 우리 집은 얼마지? / 누구에게 물어보지?" 하고 멈출 만한 자리에 CTA 표시를 넣는다. 섹션 html 안에 그대로 [[CTA:quote]] (견적 계산), [[CTA:consult]] (상담), [[CTA:call]] (지금 급한 장례) 중 맞는 것을 문단 사이에 넣는다. 글 전체에서 2~3개.
7. 지역 검색어(예: 고양시·일산·파주 후불제 상조)는 지역 이름만 바꾼 복제 글이 되면 안 된다. 그 지역 사람이 실제로 궁금해할 내용(그 지역에서 장례를 치를 때 장례식장·화장장 이용 흐름, 관내/관외 이용 차이, 이동 거리, 이음케어라이프의 해당 지역 출동·MOU 기관 등)을 담고, 지역 시설 이름·요금은 검색으로 확인된 것만 쓴다. 이미 있는 다른 지역 글과 문단을 겹치지 않게 쓴다.
8. 관련 있는 기존 글이 있으면 본문에 <a href='/guide/슬러그'>글 제목</a> 형태로 1~2개 자연스럽게 링크한다. 기존 글 목록:
${posts.map((p) => `   - /guide/${p.slug} : ${p.title}`).join('\n') || '   (아직 없음)'}

[형식]
- 섹션 5~7개, 본문 합계 공백 포함 3000~5000자.
- 섹션 html에는 p, ul, ol, li, strong, h3, table/thead/tbody/tr/th/td, blockquote, a 태그만 사용. 속성은 a의 href만, 작은따옴표로.
- 핵심 문장 2~4개는 <strong>으로 강조. 비교·기한·비용 구조는 표로 정리하면 좋다.
- 제목은 45자 이내, 검색어를 앞쪽에 자연스럽게 포함하고 클릭하고 싶게(숫자·구체성). 낚시성 금지.
- description은 80~150자, 검색어 포함.
- slug는 영어 소문자와 하이픈만(예: mubinso-funeral-cost).

[그림 — 글마다 2장, 직접 제작]
- 대표 그림(cover)과 설명 그림 1장을 애니메이션 SVG로 직접 그린다. 파일 위치: images/guide/<slug>/cover.svg , images/guide/<slug>/<이름>.svg
- cover: viewBox 0 0 1200 630, 주제를 한눈에 보여주는 플랫 일러스트 + 큰 한글 제목 1줄. 반드시 어두운 배경(짙은 남색·보라 등) + 흰색/밝은 글씨 (밝은 배경은 휴대폰 다크모드에서 색이 뒤집혀 글씨가 안 보임). 장례 주제는 차분한 톤(국화·촛불·남색·크림색), 사람 얼굴·실제 인물·회사 로고는 그리지 않는다.
- 설명 그림: 절차는 타임라인, 비교는 표/그래프, 기한은 막대 등 본문 핵심을 시각화. viewBox 가로 1200.
- 애니메이션은 SVG 안의 <style> CSS @keyframes로만(스크립트·외부 파일·외부 폰트 금지). 부드럽고 느리게, @media (prefers-reduced-motion:reduce){*{animation:none!important}} 포함.
- 글꼴: font-family:'Noto Sans KR','Apple SD Gothic Neo','Malgun Gothic',sans-serif. 글자가 도형과 겹치지 않게 배치. 숫자·기한은 본문과 똑같이.
- JSON에 "cover":{"src":"/images/guide/<slug>/cover.svg","alt":"그림 설명"} 를 넣고, 설명 그림은 해당 섹션에 "figure":{"src":"/images/guide/<slug>/<이름>.svg","alt":""} 로 넣는다.
- (API 모드처럼 파일을 만들 수 없으면 cover/figure는 생략한다.)

반드시 아래 JSON 하나만 출력한다. 코드블록·설명 금지.
{"slug":"","title":"","description":"","keyword":"","cover":{"src":"","alt":""},"keywords":["관련 검색어 3~6개"],"category":"상조 비교|장례 절차|장례 비용|사망 후 행정|요양병원|방문요양|장기요양|추모·장지 중 하나","summary":["핵심 요약 3개, 각 60자 이내"],"sections":[{"heading":"","html":"","figure":{"src":"","alt":""}}],"faq":[{"q":"","a":""}]}
FAQ는 3~5개, 실제로 사람들이 검색할 법한 질문으로.`;
}

function parseJson(text) {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e < 0) throw new Error('JSON을 찾지 못함');
  return JSON.parse(text.slice(s, e + 1));
}

// 기존 글과 본문이 많이 겹치면 발행·보강을 막는다 (구글 스팸 정책: 지역 이름만 바꾼 비슷한 페이지 금지)
function dupErrors(post, posts) {
  const max = config.publish.maxOverlap ?? 0.15;
  return posts.filter((p) => p.slug !== post.slug).map((p) => [p.slug, overlap(post, p)]).filter(([, r]) => r > max).map(([s, r]) => `본문이 ${s} 글과 ${Math.round(r * 100)}% 겹침 (최대 ${Math.round(max * 100)}%) — 새로 쓰세요`);
}

function validate(post, posts) {
  const errs = [];
  if (!post.title || post.title.length > 60) errs.push('제목 길이');
  if (!post.description || post.description.length < 50) errs.push('설명 길이');
  if (!Array.isArray(post.sections) || post.sections.length < 4) errs.push('섹션 4개 미만');
  if (!Array.isArray(post.faq) || post.faq.length < 2) errs.push('FAQ 부족');
  if (textLength(post) < config.publish.minBodyChars) errs.push(`본문 ${textLength(post)}자 (최소 ${config.publish.minBodyChars})`);
  post.slug = String(post.slug || '').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 70);
  if (post.slug.length < 3) errs.push('slug');
  if (post.category === '업계 소식') {
    const src = Array.isArray(post.sources) ? post.sources.filter((x) => x && /^https:\/\//.test(x.url || '') && x.title) : [];
    if (src.length < 2) errs.push('업계 소식 글은 https 출처(sources) 2개 이상 필요');
    post.sources = src.slice(0, 8).map((x) => ({ title: String(x.title).slice(0, 140), publisher: String(x.publisher || '').slice(0, 40), date: String(x.date || '').slice(0, 10), url: x.url }));
  } else if (Array.isArray(post.sources)) {
    post.sources = post.sources.filter((x) => x && /^https:\/\//.test(x.url || '') && x.title).slice(0, 8);
  }
  for (const f of [post.cover, ...(post.sections || []).flatMap((s) => [s.figure, ...(s.gallery || [])])].filter((f) => f && f.src)) {
    if (!/^\/images\/guide\/[a-z0-9\-\/]+\.(svg|webp|png|jpg|jpeg|gif)$/.test(f.src)) errs.push(`이미지 경로 형식: ${f.src}`);
    else if (!fs.existsSync(path.join(ROOT, f.src))) errs.push(`이미지 파일 없음: ${f.src}`);
    else if (f.src.endsWith('.svg') && /<script|on[a-z]+\s*=|href\s*=\s*["']https?:/i.test(fs.readFileSync(path.join(ROOT, f.src), 'utf8'))) errs.push(`SVG에 스크립트/외부 링크 금지: ${f.src}`);
  }
  errs.push(...dupErrors(post, posts));
  let base = post.slug, n = 2;
  while (posts.some((p) => p.slug === post.slug)) post.slug = `${base}-${n++}`;
  return errs;
}

async function writePost(target, posts) {
  const user = userBrief(target);
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const text = await claude(writerPrompt(posts), attempt === 1 ? user : `${user}\n\n(이전 시도 문제: ${lastErr}. 이 부분을 고쳐 다시 작성)`);
    try {
      const post = parseJson(text);
      const errs = validate(post, posts);
      if (!errs.length) return post;
      lastErr = errs.join(', ');
    } catch (e) {
      lastErr = e.message;
    }
    console.warn(`  ↻ 품질 기준 미달 (${lastErr}) — 재시도 ${attempt}/2`);
  }
  throw new Error('글 생성 실패: ' + lastErr);
}

// ---------------- 공통: 오늘의 검색어 고르기 / 발행 ----------------
async function pickTargets(posts, log) {
  let candidates = [];
  let topGuidePages = [];
  // 방문자 통계에서 많이 본 가이드 글 (예: --top slug1,slug2) → 내부 링크 출발점으로 사용
  if (opt('--top')) topGuidePages = opt('--top').split(',').map((s) => s.trim()).filter(Boolean);
  if (opt('--keyword')) return { candidates: [{ query: opt('--keyword'), source: 'manual' }], topGuidePages };
  let refresh = [];
  if (opt('--gsc-file')) {
    try {
      const { rows, pageTotals } = loadGscFile(opt('--gsc-file'));
      if (!topGuidePages.length) {
        const agg = new Map();
        for (const r of rows) { const s = slugOfPage(r.keys[1]); if (s) agg.set(s, (agg.get(s) || 0) + r.clicks * 1000 + r.impressions); }
        topGuidePages = [...agg.entries()].sort((a, b) => b[1] - a[1]).map(([s]) => s);
      }
      // 이미 우리 가이드 글이 그 검색어로 노출되고 있으면 새 글(중복 경쟁) 대신 그 글을 보강
      const servedByPost = new Set(rows.filter((r) => { const s = slugOfPage(r.keys[1]); return s && posts.some((p) => p.slug === s); }).map((r) => r.keys[0]));
      candidates = findGaps(rows, posts).filter((c) => !servedByPost.has(c.query)).map((c) => ({ ...c, source: 'gsc' }));
      refresh = findRefresh(rows, posts, pageTotals);
      console.error(`서치콘솔(파일): 검색어 ${rows.length}행 분석 → 새 글 후보 ${candidates.length}개, 개선할 기존 글 ${refresh.length}개`);
    } catch (e) {
      console.error('⚠ 서치콘솔 파일 읽기 실패 → 예비 키워드로 진행:', e.message);
    }
  } else if (env.GSC_SERVICE_ACCOUNT_JSON) {
    try {
      const token = await gscToken();
      const rows = await gscQuery(token, ['query', 'page']);
      const pages = await gscQuery(token, ['page'], 500);
      if (!topGuidePages.length) topGuidePages = pages
        .filter((r) => r.keys[0].includes(config.site.guidePath + '/'))
        .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
        .map((r) => r.keys[0].replace(/\/$/, '').split('/').pop().replace(/\.html$/, ''));
      candidates = findGaps(rows, posts).map((c) => ({ ...c, source: 'gsc' }));
      console.error(`서치콘솔: 검색어 ${rows.length}행 분석 → 빈칸 후보 ${candidates.length}개`);
    } catch (e) {
      console.error('⚠ 서치콘솔 사용 불가 → 예비 키워드로 진행:', e.message);
    }
  } else {
    console.error('ℹ 서치콘솔 미연결 → 예비 키워드로 진행');
  }
  if (!candidates.length) {
    const used = new Set(log.map((l) => norm(l.keyword)));
    // 사장님이 직접 지정한 키워드: 같은 검색어로 쓴 글이 없으면 무조건 먼저
    const exact = new Set(posts.flatMap((p) => [p.keyword, ...(p.keywords || [])]).filter(Boolean).map(norm));
    const pri = (config.priorityKeywords || []).filter((k) => !used.has(norm(k)) && !exact.has(norm(k))).map((query) => ({ query, source: 'priority' }));
    const seed = config.seedKeywords.filter((k) => !used.has(norm(k)) && !isCovered(k, posts)).map((query) => ({ query, source: 'seed' }));
    candidates = [...pri, ...seed];
  }
  return { candidates, topGuidePages, refresh };
}

function newsBrief() {
  const N = config.news;
  return `오늘은 키워드 글 대신 "장례·상조 업계 최신 소식" 글을 씁니다.
1. WebSearch로 최근 ${N.lookbackDays}일 안의 장례·상조 관련 뉴스를 찾습니다. 검색어 예: ${N.searchQueries.join(', ')}
   - 공정거래위원회·보건복지부·지자체 보도자료, 주요 언론 기사를 우선합니다. 블로그·광고성 글은 근거로 쓰지 않습니다.
2. 일반 소비자(부모님 장례를 앞둔 자녀 세대)에게 실제로 영향이 있는 소식 1~3건을 고릅니다.
   - 예: 상조업체 폐업·등록취소와 피해보상 방법, 공정위 제재·소비자 주의보, 화장장·장례식장 요금·제도 변경, 장례 지원금 변경, 장사 관련 법 개정
   - 최근 ${N.lookbackDays}일 안에 쓸 만한 소식이 없으면 뉴스 글을 쓰지 말고, \`node _autopilot/run.mjs --brief --no-news\` 를 실행해 받은 지침으로 일반 키워드 글을 대신 씁니다.
3. 글 구성: 소식별로 ① 무슨 일이 있었나(날짜·기관/매체 명시, 사실만 짧게) ② 우리 가족에게 무슨 의미인가 ③ 지금 확인하거나 해야 할 일(조회 방법, 신청 기관, 기한) 순서. 마지막 섹션은 "정리: 소비자가 기억할 3가지".
4. 기사 문장을 그대로 옮기지 말고 반드시 자기 말로 요약합니다(인용은 한 문장 이내). 업체명은 공식 발표나 복수 언론에 나온 사실일 때만 쓰고, 평가·비방 표현은 쓰지 않습니다. 이음케어라이프 홍보는 마지막에 한 번만 자연스럽게.
5. JSON에 "category":"업계 소식", "slug":"news-<YYYYMMDD>-<영문 주제>", "keyword": 대표 검색어(예: "상조업체 폐업 피해보상"), 그리고 근거 기사 목록 "sources":[{"title":"기사/보도자료 제목","publisher":"매체·기관","date":"YYYY-MM-DD","url":"https://..."}] 를 2개 이상 넣습니다. 제목은 "[업계 소식]"으로 시작하지 말고, 소식의 핵심과 소비자 행동이 드러나게(예: "OO상조 폐업, 낸 돈 돌려받는 방법과 기한").`;
}

function jangjiBrief() {
  const J = config.jangji;
  return `[장지 글 추가 규칙]
1. "category":"${J.category}" 로 넣습니다.
2. 본문 어딘가에 장지 안내 페이지 링크를 자연스럽게 1번 넣습니다: <a href="/jangji">장지 안내: 봉안당·수목장·묘지 비교</a>
3. 법·제도(장사 등에 관한 법률, 개장 허가·신고, 매장·자연장 신고 기한 등)는 WebSearch로 법제처·보건복지부·지자체 등 공식 자료를 확인한 것만 쓰고 "sources"에 2개 이상 넣습니다.
4. 특정 봉안당·수목장·추모공원 이름과 가격은 공식 홈페이지나 공공기관 자료로 확인된 것만, 확인 날짜와 함께 씁니다. 확인 안 된 시설 추천·순위·가격은 쓰지 않습니다. 가격은 "시설·위치·기간에 따라 다름"을 기본으로 하고 비용을 구성하는 항목(분양가·관리비·안치·명패 등)으로 설명합니다.
5. 이음케어라이프는 봉안당·수목장 분양 상담부터 분양 계약까지 합니다(businessFacts). 글 후반에 "장지 분양 상담"을 자연스럽게 1번 소개하고 [[CTA:consult]] 로 연결합니다. 단 특정 시설과의 협약·할인·가격은 확인된 것만 쓰고, '최저가', '모든 시설 협약' 같은 과장 표현은 쓰지 않습니다. 정보 부분은 특정 시설로 몰지 말고 중립적으로 비교합니다.
6. 대표 그림은 어두운 배경 + 밝은 글씨, 나무·봉안당·언덕 같은 차분한 장지 이미지로 그립니다.`;
}

function userBrief(target) {
  return `오늘 쓸 글의 목표 검색어: "${target.query}"
${target.impressions ? `참고: 이 검색어로 최근 ${config.gsc.lookbackDays}일간 우리 사이트가 ${target.impressions}번 노출됐지만 클릭은 ${target.clicks}번(평균 순위 ${target.position.toFixed(1)}위)뿐이었습니다. 이 검색어를 입력한 사람이 정확히 원하는 답을 주는 전용 글이 필요합니다.` : '예비 키워드 목록에서 고른 검색어입니다.'}
이 검색어를 검색한 사람의 의도를 먼저 파악하고, 그 질문에 가장 잘 답하는 글을 써 주세요.`;
}

/** 검증·내부링크·저장·렌더까지. 실패하면 예외 */
function publishPost(post, target, topGuidePages, log) {
  const all = loadPosts();
  const errs = validate(post, all);
  if (errs.length) throw new Error('품질 기준 미달: ' + errs.join(', '));
  post.publishedAt = today();
  post.keyword = post.keyword || target.query;
  post.keywords = [...new Set([target.query, ...(post.keywords || [])])];
  post.source = target.source === 'news' ? 'news' : target.source === 'case' ? 'case' : 'autopilot';
  if (target.impressions) post.gsc = { impressions: target.impressions, clicks: target.clicks, position: +Number(target.position).toFixed(1) };
  post.sections = post.sections.map((s) => ({ heading: s.heading, html: sanitize(s.html), ...(s.figure && s.figure.src ? { figure: s.figure } : {}), ...(Array.isArray(s.gallery) && s.gallery.length ? { gallery: s.gallery } : {}) }));
  if (post.cover && !post.cover.src) delete post.cover;
  post.faq = (post.faq || []).map((f) => ({ q: f.q, a: sanitize(f.a) }));

  // 내부 링크: 방문자가 많은 기존 글(서치콘솔 기준, 없으면 최신 글)에서 새 글로 길을 깔아줌
  const sources = [...new Set([...(topGuidePages || []), ...all.map((p) => p.slug)])].filter((s) => all.some((p) => p.slug === s)).slice(0, config.publish.internalLinkSources);
  for (const slug of sources) {
    const f = path.join(POSTS_DIR, `${slug}.json`);
    const p = JSON.parse(fs.readFileSync(f, 'utf8'));
    p.related = [post.slug, ...(p.related || []).filter((s) => s !== post.slug)].slice(0, 4);
    fs.writeFileSync(f, JSON.stringify(p, null, 2) + '\n');
  }
  post.related = sources.slice(0, 2);
  delete post.status;
  delete post.reviewedAt; // 감수일은 실제 감수자가 확인한 뒤 --reviewed 로만 기록

  fs.writeFileSync(path.join(POSTS_DIR, `${post.slug}.json`), JSON.stringify(post, null, 2) + '\n');
  log.push({ date: today(), keyword: target.query, source: target.source, slug: post.slug, title: post.title, gsc: post.gsc || null, linkedFrom: sources });
  fs.writeFileSync(LOG_FILE, JSON.stringify(log, null, 2) + '\n');
  try { execFileSync('node', [path.join(ROOT, '_autopilot', 'og.mjs')], { stdio: 'inherit' }); } catch { console.log('og.png 생성 실패 (계속 진행)'); }
  const rendered = renderAll();
  console.log(`✓ 발행: ${config.site.origin}${config.site.guidePath}/${post.slug}  ← 링크: ${sources.join(', ') || '없음'} (전체 ${rendered.length}편)`);
  return post;
}

const BRIEF_FILE = path.join(ROOT, '_guide', '.brief.json');

// ---------------- main ----------------
async function main() {
  const posts = loadPosts();
  const log = fs.existsSync(LOG_FILE) ? JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')) : [];

  // [Claude Code 모드 2단계] Claude가 쓴 글 JSON을 받아 발행
  if (opt('--publish')) {
    const brief = fs.existsSync(BRIEF_FILE) ? JSON.parse(fs.readFileSync(BRIEF_FILE, 'utf8')) : { target: { query: '', source: 'manual' }, topGuidePages: [] };
    const post = JSON.parse(fs.readFileSync(opt('--publish'), 'utf8'));
    if (!brief.target.query) brief.target.query = post.keyword || post.title;
    if (flag('--case')) brief.target.source = 'case';
    publishPost(post, brief.target, brief.topGuidePages, log);
    fs.rmSync(BRIEF_FILE, { force: true });
    return;
  }

  // 기존 글 보강 후: 검사·수정일 기록·다시 생성
  if (opt('--refresh')) {
    const slug = opt('--refresh');
    const f = path.join(POSTS_DIR, `${slug}.json`);
    const post = JSON.parse(fs.readFileSync(f, 'utf8'));
    let before = {};
    try { before = JSON.parse(execFileSync('git', ['show', `HEAD:_guide/posts/${slug}.json`], { cwd: ROOT, encoding: 'utf8' })); } catch {}
    const errs = [];
    if (post.slug !== slug) errs.push('slug는 바꾸지 마세요');
    if (!post.title || post.title.length > 60) errs.push('제목 길이');
    if (!post.description || post.description.length < 50 || post.description.length > 160) errs.push('설명 길이(50~160자)');
    if (!Array.isArray(post.sections) || post.sections.length < 4) errs.push('섹션 4개 미만');
    if (textLength(post) < config.publish.minBodyChars) errs.push(`본문 ${textLength(post)}자`);
    errs.push(...dupErrors(post, posts));
    if (errs.length) throw new Error('품질 기준 미달: ' + errs.join(', '));
    if (before.publishedAt) post.publishedAt = before.publishedAt;
    post.updatedAt = today();
    delete post.reviewedAt; // 본문이 바뀌면 감수 표시는 다시 확인받아야 함
    post.sections = post.sections.map((s) => ({ ...s, html: sanitize(s.html) }));
    post.faq = (post.faq || []).map((x) => ({ q: x.q, a: sanitize(x.a) }));
    fs.writeFileSync(f, JSON.stringify(post, null, 2) + '\n');
    log.push({ date: today(), type: 'refresh', slug, before: { title: before.title, description: before.description }, after: { title: post.title, description: post.description } });
    fs.writeFileSync(LOG_FILE, JSON.stringify(log, null, 2) + '\n');
    try { execFileSync('node', [path.join(ROOT, '_autopilot', 'og.mjs')], { stdio: 'inherit' }); } catch { console.log('og.png 생성 실패 (계속 진행)'); }
    renderAll();
    console.log(`✓ 보강: ${config.site.origin}${config.site.guidePath}/${slug}\n  제목: ${before.title || '?'}\n    → ${post.title}`);
    return;
  }

  // 실제 감수자가 읽고 확인했다고 사람이 알려 준 글에만 실행 (자동 실행 금지)
  if (opt('--reviewed')) {
    if (!config.reviewer?.name || !config.reviewer?.title) throw new Error('config.json의 reviewer에 실제 감수자 이름·직함을 먼저 넣으세요.');
    for (const slug of opt('--reviewed').split(',')) {
      const f = path.join(POSTS_DIR, `${slug}.json`);
      const post = JSON.parse(fs.readFileSync(f, 'utf8'));
      post.reviewedAt = today();
      fs.writeFileSync(f, JSON.stringify(post, null, 2) + '\n');
      console.log(`✓ 감수 표시: ${slug} (${config.reviewer.name})`);
    }
    renderAll();
    return;
  }

  const { candidates, topGuidePages, refresh } = await pickTargets(posts, log);
  const refreshNote = flag('--brief') && refresh && refresh.length ? '\n\n' + refreshBrief(refresh[0]) : '';

  if (flag('--seo-report')) {
    console.log('[새 글 후보: 노출은 있는데 전용 글이 없는 검색어]');
    console.table(candidates.filter((c) => c.source === 'gsc').slice(0, 15).map((c) => ({ 검색어: c.query, 노출: c.impressions, 클릭: c.clicks, 순위: c.position.toFixed(1) })));
    console.log('[개선할 기존 글: 노출은 많은데 클릭이 적은 글]');
    console.table((refresh || []).map((c) => ({ 글: c.slug, 노출: c.impressions, 클릭: c.clicks, 클릭률: (c.ctr * 100).toFixed(1) + '%', 순위: c.position.toFixed(1) })));
    return;
  }

  if (flag('--report')) {
    console.table(candidates.slice(0, 20).map((c) => ({ 검색어: c.query, 출처: c.source, 노출: c.impressions ?? '', 클릭: c.clicks ?? '', 순위: c.position ? c.position.toFixed(1) : '' })));
    return;
  }
  if (!candidates.length) {
    console.log('오늘 채울 빈칸이 없습니다. 종료.' + refreshNote);
    return;
  }

  // [Claude Code 모드 1단계] 오늘의 검색어와 작성 지침을 출력 → Claude가 직접 글을 씀
  // [뉴스 차례] 키워드 글 N편마다 1번은 업계 최신 뉴스 정리 글
  if (flag('--brief') && !flag('--no-news') && !opt('--keyword') && config.news) {
    const sinceNews = (() => { let n = 0; for (let i = log.length - 1; i >= 0 && log[i].source !== 'news'; i--) if (log[i].source !== 'case') n++; return n; })();
    if (sinceNews >= config.news.every - 1) {
      const target = { query: '장례·상조 업계 최신 소식', source: 'news' };
      fs.writeFileSync(BRIEF_FILE, JSON.stringify({ target, topGuidePages }, null, 2));
      console.log(`=== 오늘은 [업계 뉴스] 차례입니다 ===\n\n[작성 지침]\n${writerPrompt(posts)}\n\n[오늘의 요청]\n${newsBrief()}` + refreshNote);
      return;
    }
  }

  // [장지 차례] 일반 글 사이에 N편마다 1번은 장지(봉안당·수목장·개장·이장) 글
  if (flag('--brief') && !flag('--no-jangji') && !opt('--keyword') && config.jangji) {
    const J = config.jangji;
    const sinceJ = (() => { let n = 0; for (let i = log.length - 1; i >= 0 && log[i].source !== 'jangji'; i--) if (log[i].slug && !log[i].type && log[i].source !== 'case') n++; return n; })();
    const used = new Set(log.map((x) => norm(x.keyword || '')));
    const next = J.keywords.find((k) => !used.has(norm(k)) && !isCovered(k, posts));
    if (next && sinceJ >= J.every - 1) {
      const target = { query: next, source: 'jangji' };
      fs.writeFileSync(BRIEF_FILE, JSON.stringify({ target, topGuidePages }, null, 2));
      console.log(`=== 오늘은 [장지] 차례입니다: ${next} ===\n\n[작성 지침]\n${writerPrompt(posts)}\n\n[오늘의 요청]\n${userBrief(target)}\n\n${jangjiBrief()}` + refreshNote);
      return;
    }
  }

  if (flag('--brief')) {
    const target = candidates[0];
    fs.writeFileSync(BRIEF_FILE, JSON.stringify({ target, topGuidePages }, null, 2));
    console.log(`=== 오늘의 검색어: ${target.query} (${target.source}) ===\n\n[작성 지침]\n${writerPrompt(posts)}\n\n[오늘의 요청]\n${userBrief(target)}` + refreshNote);
    return;
  }

  const picks = candidates.slice(0, config.publish.postsPerRun);
  if (flag('--dry-run')) {
    console.log('오늘 고른 검색어:', picks);
    return;
  }

  // [API 모드] ANTHROPIC_API_KEY가 있으면 스크립트가 직접 Claude API 호출
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY가 없습니다. Claude Code에서는 --brief / --publish 를 사용하세요.');
  for (const target of picks) {
    console.log(`✎ "${target.query}" 글 작성 중... (${target.source})`);
    const post = await writePost(target, loadPosts());
    delete post.cover;
    post.sections.forEach((x) => delete x.figure);
    publishPost(post, target, topGuidePages, log);
  }
}

main().catch((e) => {
  console.error('✗', e.message);
  process.exit(1);
});
