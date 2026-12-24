// The web pages import each other by the path the site serves them at
// ("/js/x.js" = public/js/x.js). Registers a resolver so a test can import
// such a page module: import this file first, then the page with import().
import { register } from "node:module";

const publicDir = new URL("../../../public", import.meta.url).href;
register("data:text/javascript," + encodeURIComponent(`
  export function resolve(specifier, context, next) {
    return next(specifier.startsWith("/js/") ? ${JSON.stringify(publicDir)} + specifier : specifier, context);
  }
`));
