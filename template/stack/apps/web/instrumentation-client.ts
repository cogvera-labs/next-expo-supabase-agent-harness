// The browser entry. Next runs this file after the HTML document loads and BEFORE React
// hydration, so its static imports evaluate ahead of every other client module.
//
// One import, for its side effect: @app/env/client switches zod to jitless as its first
// statement (the comment there tells the whole story: zod's eval probe against this app's
// no-'unsafe-eval' CSP). The switch only helps if it runs before the first schema in the page
// is built, and client modules otherwise evaluate in import order. A form that imports
// @app/contracts sorts ahead of anything importing @app/env, so the order cannot be left to
// the import graph. This file is the one place Next guarantees runs first.
//
// Keep it synchronous and small. Next does not await asynchronous work started here.
// SOURCE: https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation-client
import '@app/env/client'
