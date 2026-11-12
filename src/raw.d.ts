/** A source file imported as its text, which Vite does and TypeScript is told of here: for the tests that pin a file's declarations. */
declare module '*?raw' {
  const text: string;
  export default text;
}
