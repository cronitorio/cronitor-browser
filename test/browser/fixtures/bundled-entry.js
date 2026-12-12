// Entry of a small application bundle: esbuild bundles the SDK into it, minifies it and
// injects a debug ID, the way a real application build would.
import * as Monitorio from '@monitorio/browser';

function failInBundle(message) {
  throw new Error(message);
}

function failLater(message) {
  setTimeout(function later() {
    failInBundle(message);
  }, 0);
}

window.Monitorio = Monitorio;
window.bundled = { failInBundle, failLater };
