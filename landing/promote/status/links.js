import "./status.js?v=3";

// A cached script that handles only the first link cannot safely switch applications.
if (!window.onhashchange) {
  const lookup = document.getElementById("lookup");
  lookup.onclick = null;
  lookup.hidden = document.getElementById("verification").hidden = document.getElementById("duration").hidden = true;
  document.getElementById("notice").textContent = "새로고침한 뒤 안내 메일의 링크를 다시 열어 주세요.";
  window.onhashchange = () => history.replaceState(null, "", location.pathname);
}
