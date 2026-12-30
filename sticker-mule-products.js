/* Place newest Sticker Mule cards beside the existing Sticker Mule collection. */
(function () {
  "use strict";

  var SECTION_ID = "mkic-sticker-mule-new";

  function findExistingCollection() {
    var heading = document.getElementById("stickermule-heading");
    if (!heading) return null;
    return heading.closest("section") || heading.parentElement;
  }

  function placeSection() {
    var section = document.getElementById(SECTION_ID);
    if (!section) return;
    var collection = findExistingCollection();
    if (!collection || !collection.parentElement) return;
    if (collection.nextElementSibling === section) return;
    collection.insertAdjacentElement("afterend", section);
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
