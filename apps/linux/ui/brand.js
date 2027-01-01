const logo = document.querySelector(".brand img");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

function updateLogo() {
  logo.src = reducedMotion.matches ? "favicon-still.svg" : "favicon.svg";
}

reducedMotion.addEventListener("change", updateLogo);
updateLogo();
