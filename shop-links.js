/* Place the marketplace directory under the shop header after the React app mounts. */
(function () {
  "use strict";

  var SECTION_ID = "mkic-shop-links";

  function findShopHeader() {
    var headings = document.querySelectorAll("h1");
    for (var i = 0; i < headings.length; i += 1) {
      var text = headings[i].textContent || "";
      if (/Mkicrattzzi Scuvgurt Shop/i.test(text)) {
        return headings[i].closest(".max-w-5xl") || headings[i].parentElement;
      }
    }
    return null;
  }

  function placeSection() {
    var section = document.getElementById(SECTION_ID);
    if (!section) return;
    var header = findShopHeader();
    if (!header || !header.parentElement) return;
    if (header.nextElementSibling === section) return;
    header.insertAdjacentElement("afterend", section);
  }

  function start() {
    placeSection();
    var root = document.getElementById("root");
    if (!root || typeof MutationObserver !== "function") return;
    var observer = new MutationObserver(function () {
      placeSection();
    });
    observer.observe(root, { childList: true, subtree: true });
    observer.observe(document.body, { childList: true });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
