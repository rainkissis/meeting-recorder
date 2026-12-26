# 회의 녹음 (아이패드용 개인 회의록 앱)

아이패드로 회의를 녹음하고, 받아쓰기(무료 Whisper 또는 네이버 CLOVA Speech), Claude로 요약, Notion 회의록 데이터베이스에 저장까지 하는 개인용 웹앱이에요. 다글로나 클로바노트에서 받아쓴 대본을 붙여 넣어 요약하고 저장할 수도 있어요.

- 앱 주소: https://rainkissis.github.io/meeting-recorder/ (Safari → 공유 → 홈 화면에 추가)
- 녹음, 대본, 요약은 아이패드 안에 저장돼요. 이 저장소에는 앱 코드만 있어요.
- 키(CLOVA, Claude, Notion)는 아이패드가 아니라 중계 서버(Cloudflare Worker)의 비밀 변수에만 저장돼요.

## 흐름

1. **녹음**: 일시정지, 메모, ★중요 표시(녹음 시간과 함께 저장). 5초마다 아이패드에 저장돼서 앱이 꺼져도 남아요.
2. **정리하기**: 엔진을 골라요.
   - **정리하기 (무료)**: Cloudflare Workers AI의 Whisper large-v3-turbo. 하루 약 3시간 30분까지 무료, 화자 구분 없음.
   - **정밀 정리 (CLOVA)**: 화자 구분, 유료(Basic 1시간 약 1,680원).
   - 긴 녹음은 아이패드가 자동으로 나눠서 보내요(무료 30초 안팎, CLOVA 20분). 다 된 부분은 저장되고, 멈추면 **이어서 정리하기**로 남은 부분만 해요.
   - 그다음 Claude가 요약해요(사내 용어집, 회의 중 메모 반영).
3. **확인**: 참석자 이름 바꾸기, 대본 검색, 시간을 눌러 그 부분 재생
4. **Notion에 저장**: 회의록 DB에 새 페이지(액션 아이템, 주제별 정리, 메모, 받아쓰기 원문). 무료 Notion의 블록 한도를 아끼려고 회의 하나에 블록 10개 안팎만 써요.

### 대본 붙여넣기 (다글로, 클로바노트 등)

1. 홈의 **대본 붙여넣기** → 받아쓴 대본 전체를 복사해서 붙여 넣어요. Apple 메모 등에 쓴 회의 중 메모도 함께 넣을 수 있어요(중요한 줄 앞에 ★).
2. **요약 만들기**를 누르면 Claude가 요약해요(사내 용어집 반영). 긴 회의는 1~3분 걸려요.
3. 확인하고 **Notion에 저장**. "녹음 출처"에는 받아쓴 곳(다글로, 클로바노트 등)이 들어가요.
- "참석자 1 00:03" 다음 줄에 내용이 오는 형식, "[00:03] 이름: 내용" 같은 형식은 화자와 시간을 알아봐요. 모르는 형식은 문단으로 나눠서 그대로 써요.

## 중계 서버 만들기 (처음 한 번, PC에서 10분)

아이패드 브라우저는 보안 규칙 때문에 CLOVA·Notion에 직접 접속할 수 없어서, 키를 맡아 대신 전달해 주는 작은 서버가 필요해요. Cloudflare 무료 요금제로 충분해요.

1. [Cloudflare](https://dash.cloudflare.com/sign-up)에 무료 가입해요.
2. 왼쪽 메뉴 **Compute (Workers)** → **Workers & Pages** → **Create** → **Start with Hello World** → 이름을 `meeting-recorder`로 → **Deploy**.
3. **Edit code**를 누르고, 기존 코드를 모두 지운 뒤 이 저장소의 [`server/worker.js`](server/worker.js) 내용을 붙여 넣고 **Deploy**.
4. Worker의 **Settings → Variables and Secrets → Add**에서 아래 8개를 **Secret**으로 추가해요.

   | 이름 | 값 |
   | --- | --- |
   | `APP_KEY` | 앱 비밀번호. 아무 긴 문자열(예: 영문+숫자 20자) |
   | `CLOVA_INVOKE_URL` | CLOVA Speech 도메인 → 빌더 → 설정 → 연동 정보의 Invoke URL |
   | `CLOVA_SECRET_KEY` | 같은 화면의 Secret Key |
   | `ANTHROPIC_API_KEY` | PC `meeting-tool\keys.txt`의 같은 이름 값 |
   | `NOTION_TOKEN` | PC `meeting-tool\keys.txt`의 같은 이름 값 |
   | `NOTION_DATA_SOURCE_ID` | PC `meeting-tool\keys.txt`의 같은 이름 값 |
   | `GLOSSARY` | 사내 용어집. PC `meeting-tool\glossary.txt` 내용을 그대로 붙여 넣기 |
   | `TAGS` | 기존 Notion 태그를 쉼표로 (예: `보고, 회의`) |

5. 무료 엔진: Worker의 **Settings → Bindings → Add → Workers AI**, 이름(Variable name)은 `AI` → **Deploy**.
6. Worker 주소(`https://meeting-recorder.<내 이름>.workers.dev`)를 복사해요.
7. 아이패드 앱 → **⚙ 설정**에 서버 주소와 앱 비밀번호를 넣고 **연결 확인**을 눌러 무료 엔진 ✓ Claude ✓ Notion ✓ 이 뜨면 끝이에요(CLOVA는 정밀 정리를 쓸 때만 필요해요).

## 서버 코드 바꾸기 (앱이 "서버 코드가 예전 버전이에요"라고 할 때)

1. Cloudflare → Workers & Pages → 이 Worker → **Edit code**.
2. 기존 코드를 모두 지우고 이 저장소의 [`server/worker.js`](server/worker.js) 내용을 붙여 넣은 뒤 **Deploy**. 비밀 변수와 연결(Bindings)은 그대로 남아요.
3. 아이패드 앱 → ⚙ 설정 → **연결 확인**에서 "예전 버전" 안내가 사라지면 끝이에요.

## CLOVA Speech 준비

1. [네이버 클라우드](https://www.ncloud.com)에 가입하고 결제 수단을 등록해요.
2. 콘솔 → AI Services → **CLOVA Speech** → 이용 신청 → **도메인 생성**(장문 인식, 한국어).
3. 도메인의 빌더 → 설정 → 연동 정보에서 Invoke URL과 Secret Key를 복사해요.

## 알아 둘 점

- 아이패드는 한 번에 한 앱만 마이크를 쓸 수 있어요. 녹음 중 다른 앱으로 가면 녹음이 멈출 수 있고, 돌아오면 "이어서 녹음"이 떠요.
- 받아쓰기 중에는 화면을 켜 두세요. 1시간 녹음은 보통 몇 분 걸려요.
- 녹음이 여러 조각으로 나뉘면 조각마다 따로 받아써서, 조각끼리 화자 번호가 다를 수 있어요.
- "파일 보내기"로 녹음과 메모 파일을 OneDrive 등에 백업할 수도 있어요(PC의 "내 회의록" 앱과 호환).
