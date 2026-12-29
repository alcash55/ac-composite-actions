import { describe, expect, it } from 'bun:test';
import { parsePrNumber, parseRepo, requireEnv } from './config.js';

describe('parsePrNumber', () => {
  it('accepts a plain positive integer, with surrounding whitespace', () => {
    expect(parsePrNumber('7')).toBe(7);
    expect(parsePrNumber(' 42\n')).toBe(42);
  });

  // parseInt('12abc') is 12 and parseInt('1.5') is 1. Either would comment on
  // the wrong pull request.
  it.each(['12abc', '1.5', '0', '-3', '07', '', 'nope'])('rejects %p', (value) => {
    expect(() => parsePrNumber(value)).toThrow(`PR_NUMBER must be a positive integer, received "${value}"`);
  });
});

describe('parseRepo', () => {
  it('splits owner/repo', () => {
    expect(parseRepo('alcash55/Resume')).toEqual({ owner: 'alcash55', repo: 'Resume' });
  });

  it.each(['alcash55', 'alcash55/', '/Resume', 'a/b/c'])('rejects %p', (value) => {
    expect(() => parseRepo(value)).toThrow('ORG must be in "owner/repo" form');
  });
});

describe('requireEnv', () => {
  it('names every missing key', () => {
    expect(() => requireEnv({ A: 'x' }, ['A', 'B', 'C'])).toThrow('Missing required input(s): B, C');
  });
});
