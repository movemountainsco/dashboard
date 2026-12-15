export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@netlify/blobs') {
    return {
      shortCircuit: true,
      url: new URL('./memory-blobs.mjs', import.meta.url).href,
    };
  }
  return nextResolve(specifier, context);
}
