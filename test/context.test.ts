// What the browser core says about the page: the URL filter for the Referer header.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { filterUrlQuery } from '../src/context';

describe('filterUrlQuery', () => {
  it('replaces the values of sensitive query parameters and keeps the rest of the URL', () => {
    const cases: Array<[string, string]> = [
      ['https://app.example.com/reset?token=SECRET', 'https://app.example.com/reset?token=[Filtered]'],
      [
        'https://app.example.com/cb?plan=pro&reset_token=SECRET&page=2&SessionId=SECRET#step',
        'https://app.example.com/cb?plan=pro&reset_token=[Filtered]&page=2&SessionId=[Filtered]#step',
      ],
      // The name is matched as written and as decoded.
      ['https://app.example.com/?api%5Fkey=SECRET&pass%77ord=SECRET', 'https://app.example.com/?api%5Fkey=[Filtered]&pass%77ord=[Filtered]'],
      // A name without a value, an empty pair, and a value with "=" in it.
      ['https://app.example.com/?sid&&auth=a=b=c&x=1', 'https://app.example.com/?sid&&auth=[Filtered]&x=1'],
      // Nothing to filter: the URL is returned as it is.
      ['https://app.example.com/orders?page=3&sort=date#details', 'https://app.example.com/orders?page=3&sort=date#details'],
      ['https://app.example.com/token/SECRET-IN-PATH', 'https://app.example.com/token/SECRET-IN-PATH'],
      ['https://app.example.com/?', 'https://app.example.com/?'],
      ['https://app.example.com/#token=IN-FRAGMENT', 'https://app.example.com/#token=IN-FRAGMENT'],
      ['', ''],
    ];
    for (const [url, expected] of cases) assert.equal(filterUrlQuery(url), expected);
  });

  it('is linear in the length of the URL', () => {
    const url = `https://app.example.com/?${'&'.repeat(200_000)}${'token=x&'.repeat(50_000)}`;
    const started = performance.now();
    const filtered = filterUrlQuery(url);
    const elapsed = performance.now() - started;
    assert.ok(filtered.endsWith('token=[Filtered]&'));
    assert.ok(elapsed < 2000, `${elapsed} ms`);
  });
});
