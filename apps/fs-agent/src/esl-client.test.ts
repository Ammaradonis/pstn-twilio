import { describe, expect, it } from 'vitest';

import { parseHeaders, replyTextFor } from './esl-client';

/**
 * The Event Socket reply parser.
 *
 * The case that matters is `api/response`: FreeSWITCH returns the result of an
 * `api …` command in the body and omits `Reply-Text`. Reading only the header made
 * every command resolve to `''`, which is why the media-server status panel showed
 * blanks and why every `uuid_kill`/`uuid_hold` result was reported as a failure.
 */

describe('replyTextFor', () => {
  it('reads the body of an api/response frame', () => {
    const text = replyTextFor(
      'api/response',
      { 'content-type': 'api/response', 'content-length': '42' },
      'FreeSWITCH (Version 1.11.4) is ready\n',
    );
    expect(text).toBe('FreeSWITCH (Version 1.11.4) is ready');
  });

  it('reads Reply-Text for a command/reply frame', () => {
    const text = replyTextFor(
      'command/reply',
      { 'content-type': 'command/reply', 'reply-text': '+OK accepted' },
      '',
    );
    expect(text).toBe('+OK accepted');
  });

  it('falls back to the body when an api/response carries no body text', () => {
    expect(replyTextFor('api/response', {}, '')).toBe('');
  });

  it('never returns whitespace only', () => {
    expect(replyTextFor('command/reply', {}, '\n\n')).toBe('');
  });
});

describe('parseHeaders', () => {
  it('lower-cases names and trims values', () => {
    expect(parseHeaders('Content-Type: api/response\nContent-Length: 7')).toEqual({
      'content-type': 'api/response',
      'content-length': '7',
    });
  });
});
