**한국어** | [English](./README.en.md)

# <img align="left" src="src/icons/icon48.png"/>LinKHU

경희대학교 학생들이 자주 사용하는 핵심 웹서비스들을 클릭 한 번으로 즉시 이동하세요.
[홈페이지](https://linkhu.nageunelab.com/)에서 주요 기능을 한눈에 볼 수 있습니다.

<p>
  <a href="https://github.com/kangkyunghyun/LinKHU/releases/latest"><img alt="GitHub Release" src="https://img.shields.io/github/v/release/kangkyunghyun/LinKHU?style=flat-square&logo=github&label=release"></a>
  <a href="./LICENSE"><img alt="GitHub License" src="https://img.shields.io/github/license/kangkyunghyun/LinKHU?style=flat-square&logo=github"></a>
  <a href="https://github.com/kangkyunghyun/LinKHU/actions/workflows/validation.yml"><img alt="Validation Status" src="https://img.shields.io/github/actions/workflow/status/kangkyunghyun/LinKHU/validation.yml?branch=main&style=flat-square&logo=githubactions&label=validation"></a>
  <a href="https://chromewebstore.google.com/detail/ihidkmjkpfphgljieecfcikljaopcldp"><img alt="Chrome Web Store Users" src="https://img.shields.io/chrome-web-store/users/ihidkmjkpfphgljieecfcikljaopcldp?style=flat-square&logo=googlechrome&label=chrome%20users"></a>
  <a href="https://chromewebstore.google.com/detail/ihidkmjkpfphgljieecfcikljaopcldp"><img alt="Chrome Web Store Version" src="https://img.shields.io/chrome-web-store/v/ihidkmjkpfphgljieecfcikljaopcldp?style=flat-square&logo=googlechrome&label=chrome%20version"></a>
  <a href="https://chromewebstore.google.com/detail/ihidkmjkpfphgljieecfcikljaopcldp"><img alt="Chrome Web Store Rating" src="https://img.shields.io/chrome-web-store/rating/ihidkmjkpfphgljieecfcikljaopcldp?style=flat-square&logo=googlechrome&label=chrome%20rating"></a>
  <a href="https://addons.mozilla.org/ko/firefox/addon/linkhu"><img alt="Firefox Add-ons Users" src="https://img.shields.io/amo/users/linkhu?style=flat-square&logo=firefoxbrowser&label=firefox%20users"></a>
  <a href="https://addons.mozilla.org/ko/firefox/addon/linkhu"><img alt="Firefox Add-ons Version" src="https://img.shields.io/amo/v/linkhu?style=flat-square&logo=firefoxbrowser&label=firefox%20version"></a>
  <a href="https://addons.mozilla.org/ko/firefox/addon/linkhu"><img alt="Firefox Add-ons Weekly Downloads" src="https://img.shields.io/amo/dw/linkhu?style=flat-square&logo=firefoxbrowser&label=firefox%20downloads"></a>
</p>

[![Chrome Web Store](./landing/assets/store/chrome-web-store.png)](https://chromewebstore.google.com/detail/ihidkmjkpfphgljieecfcikljaopcldp)
[![Naver Whale Store](./landing/assets/store/whalestore-sm.png)](https://store.whale.naver.com/detail/njhgalaophlilmhapklabocladclmhoc)
[![Firefox Add-ons](./landing/assets/store/firefox-sm.png)](https://addons.mozilla.org/ko/firefox/addon/linkhu)

## 🔗 경희대학교 자주 찾는 웹서비스 바로가기 제공
### 🏫 지원 웹서비스

학사·포털, 생활·복지, 장학·진로·창업, 교육·역량, 캠퍼스·문화, 대학·행정 같은 교내 주제별 서비스부터 단과대, 대학원, 학과/전공까지 총 257개 서비스를 지원하며, 설정 페이지에서 원하는 것만 골라 담을 수 있습니다.
전체 목록은 [Supported Services](./docs/supported-services.md)에서 확인할 수 있습니다.

### 🔎 팝업 검색

팝업 상단 검색창에서 서비스 이름, ID, 카테고리로 원하는 바로가기를 찾을 수 있습니다.

- `/` 키를 누르면 검색창으로 바로 이동합니다.
- 이름이 일치하는 서비스가 먼저 표시되고, `Enter`를 누르면 첫 번째 결과를 현재 탭에서 엽니다.
- 검색어가 없을 때는 설정 페이지에서 저장한 내 바로가기 목록이 표시됩니다.

### 💬 문의하기

팝업과 설정 페이지 하단의 **문의하기**에서 문의 유형을 고르고 GitHub 계정 없이 바로 의견을 보낼 수 있습니다. 답변이 필요하면 이메일을 함께 남길 수 있습니다.

## 👀 미리보기

|                                  실행 화면                                   |                                 팝업 화면                                 |
| :--------------------------------------------------------------------------: | :-----------------------------------------------------------------------: |
|     <img src="landing/assets/screenshots/screenshot.png" alt="Main Screenshot" width="500"/>     | <img src="landing/assets/screenshots/screenshot-popup.png" alt="Popup Screenshot" width="270"/> |
|                                  설정 화면                                   |                                                                           |
| <img src="landing/assets/screenshots/screenshot-options.png" alt="Options Screenshot" width="500"/> |                                                                           |

## 🚀 설치 방법

### 방법 1: 브라우저 스토어에서 설치
1. 사용하는 브라우저의 스토어 페이지로 이동합니다.
   [Chrome 웹 스토어](https://chromewebstore.google.com/detail/ihidkmjkpfphgljieecfcikljaopcldp) · [Whale 스토어](https://store.whale.naver.com/detail/njhgalaophlilmhapklabocladclmhoc) · [Firefox Add-ons](https://addons.mozilla.org/ko/firefox/addon/linkhu)
2. "추가" 버튼을 클릭합니다.
3. 확장 앱을 브라우저에 고정해 두고 사용하면 더욱 편리합니다.

### 방법 2: 수동 설치
1. 이 저장소를 `git clone` 하거나 ZIP으로 다운로드하여 압축을 풉니다.
2. 크롬 브라우저 주소창에 `chrome://extensions`를 입력하여 이동합니다.
3. 우측 상단의 '개발자 모드'를 켭니다.
4. '압축해제된 확장 프로그램을 로드합니다' 버튼을 클릭합니다.
5. 다운로드 받은 폴더 내 src 폴더를 선택합니다.
6. 확장 앱을 브라우저에 고정해 두고 사용하면 더욱 편리합니다.

## ⌨️ 단축키

LinKHU 팝업은 기본 단축키로 빠르게 열 수 있습니다.

- Windows/Linux: `Ctrl + Shift + L`
- macOS: `Command + Shift + L`

브라우저나 다른 확장 프로그램의 단축키와 충돌하면 기본 단축키가 동작하지 않을 수 있습니다. 이 경우 브라우저 확장 프로그램 단축키 설정 화면에서 LinKHU 단축키를 직접 다시 지정해주세요.

- Chrome: `chrome://extensions/shortcuts`
- Whale: `whale://extensions/shortcuts`
- Firefox: `about:addons` → 톱니바퀴 메뉴 → 확장 기능 단축키 관리

## 🛠 개발

```bash
npm run check:links -- --report /tmp/linkcheck-report.md --state /tmp/link-check-state.json  # 지원 서비스 실제 접속 검사
npm run build   # 테스트 + 데이터 검증 + 패키징을 한 번에 실행
```

개별 스크립트는 [package.json](./package.json)의 `scripts`를, 작업 규칙은 [AGENTS.md](./AGENTS.md)를 참고하세요.
지원 서비스 접속 검사는 매일 사용자가 적은 한국 시각 04:17에 실행하며, 첫 실패는 관찰하고, 최초 발견일의 다음 UTC 날짜에도 실패한 서비스(지속 2일 이상)만 이슈 하나로 알립니다. 해외 망에서는 교내 사이트 일부가 접속을 막으므로 GitHub 러너가 아니라 국내 서버에서 실행하고, 이전 실패 상태도 그 서버에 둡니다. 서버 설정은 [scripts/link-check-daily.sh](scripts/link-check-daily.sh) 머리말에 있습니다.
릴리스와 스토어 배포 절차는 스펙 [§7-5 릴리스](docs/spec/7-5-RELEASE.md)와 [§7-6 스토어 제출](docs/spec/7-6-STORE.md)에 있습니다.

## 📁 프로젝트 구조

```text
LinKHU/
├── src/                       # 확장 프로그램 소스
│   ├── manifest.json          # 확장 매니페스트 (버전 관리)
│   ├── data.js                # 지원 서비스 목록 (단일 소스)
│   ├── shared.js              # 팝업·설정 공통 검색/설정 유틸
│   ├── popup.{html,js,css}    # 팝업 화면
│   ├── options.{html,js,css}  # 설정 페이지
│   ├── version.js             # 업데이트 확인
│   ├── feedback.js            # 문의 전송
│   ├── images/                # 카테고리별 서비스 아이콘
│   └── icons/                 # 확장 프로그램 아이콘
├── assets/icons/              # 아이콘 SVG 원본
├── docs/                      # 스펙 + 운영 문서
│   ├── spec/                 # 배경·요구사항·설계·계약·구현·운영 + DECISIONS.md
│   ├── copy/                 # 스토어·커뮤니티 문구
│   └── releases/             # 버전별 릴리스 노트
├── landing/                   # GitHub Pages 랜딩
│   ├── index.html             # 랜딩 페이지
│   ├── landing.{js,css}       # 랜딩 검색·문의·스타일
│   └── assets/                # 랜딩 데이터, 서비스 아이콘, 스크린샷
├── scripts/                   # 데이터 검증·패키징·스토어 배포 스크립트
├── tests/                     # node --test 기반 테스트
└── .github/workflows/         # 검증·릴리스·스토어 배포 자동화
```

## 🐛 버그 제보 및 기여

Issue와 Pull Request를 통한 제보와 기여는 언제나 환영입니다.
가볍게 의견만 남기고 싶다면 확장 프로그램 또는 [홈페이지](https://linkhu.nageunelab.com/)의 문의하기를 이용해주세요.
문의로 보낸 내용과 홈페이지 방문 통계를 어떻게 다루는지는 [개인정보 처리방침](https://linkhu.nageunelab.com/privacy/)에 있습니다.

- 버그 제보: Bug Report 템플릿을 사용해주세요.
- 지원 웹 서비스 추가 요청: Service Request 템플릿에 서비스 이름, URL, 카테고리, 아이콘 정보를 적어주세요.
- 기능 제안: Feature Request 템플릿에 제안 배경과 기대 동작을 적어주세요.
- 직접 수정 PR: 관련 이슈를 먼저 만들고, 변경 후 검증 결과를 PR 본문에 남겨주세요.

## 🙏 Credits
UI 아이콘은 [Reicon](https://github.com/huntiezz/reicon)(MIT License)을 사용합니다.

## 📜 License
This project is licensed under the [MIT License](./LICENSE)  
