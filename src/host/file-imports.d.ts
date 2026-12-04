/** Bun hands a file imported `with { type: "file" }` over as its path, also for the copy a compiled host embeds.
 *  bun-types declares this only for TypeScript 7.1 and later. */
declare module "*.wasm" {
  const path: string;
  export default path;
}
