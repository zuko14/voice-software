// unpdf's typings name its optional canvas library. We never draw a page, so we do not install it; this stand-in keeps tsc from failing inside node_modules.
// Remove it when an ADR adds @napi-rs/canvas to read scanned PDFs.
declare module '@napi-rs/canvas' {}
