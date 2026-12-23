import { describe, expect, it } from 'vitest';
import type { Assembly } from '../../assembly/assembly';
import { compile } from '..';
import { evaluate } from '../eval';
import { DslError } from '../lexer';
import { parse } from '../parser';

const build = (src: string, sketches: Record<string, string> = {}) =>
  evaluate(parse(src), { resolve: (name) => sketches[name] });

const buildErr = (src: string): DslError => {
  try {
    build(src);
  } catch (e) {
    if (e instanceof DslError) return e;
    throw e;
  }
  throw new Error('expected the sketch to fail to compile');
};

/** A rivet fastened to a leaf's boss: one join, and so at most one ring of solder. */
const parts = `
  part petal = leaf(length: 20, width: 10, boss: 2)
  part stud = rivet(head: 3, height: 1, shank: 2, grip: 1)`;
const form = `
  form f { place petal
    fasten stud to petal.boss }`;
const studded = parts + form;

const solder = (assembly: Assembly) => assembly.placements.filter((p) => p.part.name === 'solder').length;

describe('joins: what a sketch says', () => {
  it('is 1 for "joins cast"', () => {
    expect(build(`joins cast${studded}`).cast).toBe(1);
  });

  it('is the number where one is given, as any expression', () => {
    expect(build(`joins cast 0.5${studded}`).cast).toBe(0.5);
    expect(build(`let soft = 0.2\njoins cast soft * 2 + 0.1${studded}`).cast).toBeCloseTo(0.5);
  });

  it('gives the number its own span, for the editor to scrub', () => {
    const statement = parse('joins cast 0.5').statements[0];
    expect(statement).toMatchObject({ kind: 'joins', how: 'cast', value: { kind: 'number', span: { start: 11, end: 14 } } });
  });

  it('is absent for "joins soldered", and where nothing is said', () => {
    expect('cast' in build(`joins soldered${studded}`)).toBe(false);
    expect('cast' in build(studded)).toBe(false);
  });

  it('may stand below the form it governs', () => {
    const sketch = build(`${studded}\njoins cast 0.5`);
    expect(sketch.cast).toBe(0.5);
    expect(solder(sketch.assembly)).toBe(0);
  });

  it('takes the last where it is said twice, as "material" does', () => {
    const soldered = build(`joins cast${studded}\njoins soldered`);
    expect(soldered.cast).toBeUndefined();
    expect(solder(soldered.assembly)).toBe(1);
    const cast = build(`joins soldered${studded}\njoins cast 2`);
    expect(cast.cast).toBe(2);
    expect(solder(cast.assembly)).toBe(0);
  });

  it.each([
    ['let n = 1', 'let n = 1'],
    ['seed 3', 'seed 3'],
    ['material gold', 'material gold'],
    ['joins cast', 'joins cast'],
    ['part q = leaf(length: 5, width: 2)', 'a part'],
    ['unit u { }', 'a unit'],
    ['form g { }', 'a form'],
  ])('does not take the statement after "cast" for its number: %s', (next) => {
    const sketch = build(`joins cast\n${next}${studded}`);
    expect(sketch.cast).toBe(1);
  });

  it('does not take a following "use" for its number', () => {
    expect(build(`joins cast\nuse other${studded}`, { other: 'form g { }' }).cast).toBe(1);
  });

  it('ends the words of a material on the same line', () => {
    expect(build(`material gold joins cast${studded}`)).toMatchObject({ metal: 'gold', cast: 1 });
  });

  it('leaves "joins", "cast" and "soldered" free to name things', () => {
    const sketch = build(`
      let cast = 2
      let soldered = 3
      part joins = leaf(length: soldered * 10, width: 10)
      joins cast cast
      form f { place joins scale cast }
    `);
    expect(sketch.cast).toBe(2);
    expect(sketch.assembly.placements[0].part.name).toBe('joins');
    expect(build('part cast = leaf(length: 20, width: 10)\nform soldered { place cast }').formName).toBe('soldered');
  });
});

describe('joins: errors', () => {
  const rest = '\nform f { }';
  const where = (src: string) => {
    const e = buildErr(src);
    return { message: e.message, line: e.span.line, text: src.slice(e.span.start, e.span.end) };
  };

  it('refuses a word that is neither', () => {
    expect(where(`seed 1\njoins glued${rest}`)).toEqual({
      message: 'joins are "cast" or "soldered", found "glued"', line: 2, text: 'glued',
    });
  });

  it.each([
    'joins',
    'joins\nform g { }',
    'seed 1\njoins\nlet n = 1',
  ])('refuses no word at all, on the line it is missing from: %j', (src) => {
    const e = buildErr(src);
    expect(e.message).toBe('joins needs a word after it — "cast" or "soldered"');
    expect(src.slice(e.span.start, e.span.end)).toBe('joins');
    expect(e.span.line).toBe(src.startsWith('seed') ? 2 : 1);
  });

  it('refuses a number where the word belongs', () => {
    expect(where(`joins 0.5${rest}`)).toEqual({
      message: 'joins are "cast" or "soldered", found "0.5"', line: 1, text: '0.5',
    });
  });

  it.each(['0.5', '-1', '(2)', 'half'])('refuses a number after "soldered": %s', (given) => {
    const e = where(`joins soldered ${given}${rest}`);
    expect(e.message).toBe('"joins soldered" takes no number — only "cast" has a strength');
    expect(e.line).toBe(1);
  });

  it.each(['0', '-1', '1 - 1', '"strong"', '(1, 2, 3)', 'glued', 'rnd(1, 2)'])(
    'refuses a strength of %s', (given) => {
      const e = where(`joins cast ${given}${rest}`);
      expect(e.message).toBe('"joins cast" takes a number above 0: 1 is full strength, 0.5 half as strong');
      expect(e.line).toBe(1);
    },
  );

  it('reaches the editor with its line', () => {
    expect(compile('form f { }\njoins cast 0').error).toMatchObject({ line: 2, message: expect.stringMatching(/^"joins cast" takes/) });
  });
});

describe('joins: solder', () => {
  it('leaves a sketch without the line as it was', () => {
    expect(solder(build(studded).assembly)).toBe(1);
    expect(solder(build(`joins soldered${studded}`).assembly)).toBe(1);
  });

  it('is not laid between two parts of the default metal when cast', () => {
    const sketch = build(`joins cast${studded}`);
    expect(solder(sketch.assembly)).toBe(0);
    expect(sketch.assembly.placements).toHaveLength(2);
  });

  it('is not laid where one part names the metal the sketch defaults to', () => {
    const src = `material silver\njoins cast${parts} in silver${form}`;
    expect(solder(build(src).assembly)).toBe(0);
    expect(solder(build(`joins cast${parts}${form}\nmaterial silver`).assembly)).toBe(0);
  });

  it('is not laid between two parts of one metal in two finishes', () => {
    const src = `joins cast${parts} in gold satin
      form f { place petal in gold polished
        fasten stud to petal.boss }`;
    expect(solder(build(src).assembly)).toBe(0);
  });

  it('is laid between two metals, cast or not', () => {
    const src = `material gold\njoins cast${parts} in silver${form}`;
    expect(solder(build(src).assembly)).toBe(1);
  });

  it('judges the two metals by a "material" line that stands below the form', () => {
    expect(solder(build(`joins cast${parts} in silver${form}\nmaterial silver`).assembly)).toBe(0);
    expect(solder(build(`joins cast${parts} in silver${form}\nmaterial gold`).assembly)).toBe(1);
  });

  it('is laid where one part names a metal and the sketch has no default', () => {
    // what the other part will be drawn in is the page's choosing, so it is not known to be the same
    expect(solder(build(`joins cast${parts} in silver${form}`).assembly)).toBe(1);
  });
});

describe('joins: brought in by "use"', () => {
  const host = (line: string) => `${line}\nuse bud\nform g { place bud\n place bud at (30, 0, 0) }`;

  it('does not reach the sketch that uses it', () => {
    const sketch = build(host(''), { bud: `joins cast${studded}` });
    expect('cast' in sketch).toBe(false);
    expect(solder(sketch.assembly)).toBe(2);
  });

  it('is governed by the using sketch, whatever it says of itself', () => {
    for (const own of ['', 'joins soldered\n']) {
      const sketch = build(host('joins cast 0.5'), { bud: own + studded });
      expect(sketch.cast).toBe(0.5);
      expect(solder(sketch.assembly)).toBe(0);
    }
  });

  it('is governed from the top through a chain of uses', () => {
    const sketch = build(host('joins cast'), {
      bud: 'use seedling\nform b { place seedling }',
      seedling: studded,
    });
    expect(solder(sketch.assembly)).toBe(0);
  });

  it('judges an imported part left in no metal by the using sketch\'s', () => {
    const bud = `${parts} in silver${form}`;
    expect(solder(build(host('material silver\njoins cast'), { bud }).assembly)).toBe(0);
    expect(solder(build(host('material gold\njoins cast'), { bud }).assembly)).toBe(2);
  });

  it('keeps an imported sketch\'s own default metal', () => {
    const bud = `material silver\n${parts} in silver${form}`;
    expect(solder(build(host('material gold\njoins cast'), { bud }).assembly)).toBe(0);
  });
});
