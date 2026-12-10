// What the browser core says about the page: the query filter for URLs, and the request of an event.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { collectRequestInfo, filterQueryString, filterUrlQuery } from '../src/context';

describe('filterUrlQuery with sendDefaultPii', () => {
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
      // The fragment: name=value pairs in it, and a query in it, are filtered by name.
      ['https://app.example.com/#token=IN-FRAGMENT', 'https://app.example.com/#token=[Filtered]'],
      [
        'https://app.example.com/cb#access_token=SECRET&expires_in=3600&state=xyz',
        'https://app.example.com/cb#access_token=[Filtered]&expires_in=3600&state=xyz',
      ],
      ['https://app.example.com/#/orders?page=3&session=SECRET', 'https://app.example.com/#/orders?page=3&session=[Filtered]'],
      ['https://app.example.com/docs#install', 'https://app.example.com/docs#install'],
      // A malformed escape in a name: matched as written, nothing throws.
      ['/?%E0%A4%A=1&tok%zzen=2&%token=3', '/?%E0%A4%A=1&tok%zzen=2&%token=[Filtered]'],
      ['', ''],
    ];
    for (const [url, expected] of cases) assert.equal(filterUrlQuery(url, true), expected, url);
  });
});

describe('filterUrlQuery without sendDefaultPii (the default)', () => {
  it('replaces every query value by [Filtered] and keeps the names', () => {
    const cases: Array<[string, string]> = [
      ['https://app.example.com/search?email=a%40b.example&page=2', 'https://app.example.com/search?email=[Filtered]&page=[Filtered]'],
      // Relative URLs, with and without a path.
      ['/orders?page=3&sort=date', '/orders?page=[Filtered]&sort=[Filtered]'],
      ['?q=x', '?q=[Filtered]'],
      ['orders/list?q=x', 'orders/list?q=[Filtered]'],
      // No query: as it is.
      ['https://app.example.com/orders/42', 'https://app.example.com/orders/42'],
      ['/token/SECRET-IN-PATH', '/token/SECRET-IN-PATH'],
      ['https://app.example.com/?', 'https://app.example.com/?'],
      // A parameter without a value stays; an empty value is a value; empty pairs stay.
      ['/?flag&a=1&&b', '/?flag&a=[Filtered]&&b'],
      ['/?a=&b=', '/?a=[Filtered]&b=[Filtered]'],
      // Repeated names: each value.
      ['/?id=1&id=2&id=3', '/?id=[Filtered]&id=[Filtered]&id=[Filtered]'],
      // ";" is not a separator: it is part of the value.
      ['/?a=1;b=2&c=3', '/?a=[Filtered]&c=[Filtered]'],
      // A value that is already filtered stays the same.
      ['/?a=[Filtered]&b=2', '/?a=[Filtered]&b=[Filtered]'],
      // The fragment: a query in it (hash routing) and name=value pairs in it (an OAuth
      // answer) lose their values. A fragment without "=" and "?" stays as it is.
      ['/cart?step=2#pay?card=4111', '/cart?step=[Filtered]#pay?card=[Filtered]'],
      ['/cart#pay?card=4111&cvc=123', '/cart#pay?card=[Filtered]&cvc=[Filtered]'],
      ['https://app.example.com/#token=IN-FRAGMENT', 'https://app.example.com/#token=[Filtered]'],
      ['/cb#access_token=AT&token_type=bearer&flag', '/cb#access_token=[Filtered]&token_type=[Filtered]&flag'],
      ['/app#/orders/42', '/app#/orders/42'],
      ['/docs#install', '/docs#install'],
      ['/docs?v=2#', '/docs?v=[Filtered]#'],
      ['#a=1', '#a=[Filtered]'],
      // Malformed percent-encoding does not throw.
      ['/?%E0%A4%A=%zz&b=%', '/?%E0%A4%A=[Filtered]&b=[Filtered]'],
      // "+" and encoded names stay as written.
      ['/?first+name=Ada+L&a%5Fb=1', '/?first+name=[Filtered]&a%5Fb=[Filtered]'],
      ['', ''],
    ];
    for (const [url, expected] of cases) {
      assert.equal(filterUrlQuery(url), expected, url);
      assert.equal(filterUrlQuery(url, false), expected, url);
      // Filtering twice gives the same result.
      assert.equal(filterUrlQuery(filterUrlQuery(url)), expected, url);
    }
  });

  it('filterQueryString applies the same rule to a query string without "?"', () => {
    assert.equal(filterQueryString('a=1&flag&&token=x'), 'a=[Filtered]&flag&&token=[Filtered]');
    assert.equal(filterQueryString('a=1&flag&&token=x', true), 'a=1&flag&&token=[Filtered]');
    assert.equal(filterQueryString(''), '');
  });
});

describe('filterUrlQuery on long input', () => {
  it('is linear in the length of the URL', () => {
    for (const pii of [true, false]) {
      const url = `https://app.example.com/?${'&'.repeat(200_000)}${'token=x&'.repeat(50_000)}`;
      const started = performance.now();
      const filtered = filterUrlQuery(url, pii);
      const elapsed = performance.now() - started;
      assert.ok(filtered.endsWith('token=[Filtered]&'));
      assert.ok(elapsed < 2000, `${elapsed} ms`);
    }
  });

  it('filters 100 KB of hostile query in well under a second', () => {
    const inputs = [
      `/?${'a'.repeat(100_000)}=1`,
      `/?a=${'%'.repeat(100_000)}`,
      `/?${'%E0'.repeat(33_000)}=1`,
      `/?${'tokenx'.repeat(17_000)}=1`,
      `/?${'a=b&'.repeat(25_000)}`,
      `/?${'='.repeat(100_000)}`,
      `/${'?'.repeat(100_000)}`,
      `/?a=1${'#'.repeat(100_000)}`,
    ];
    for (const pii of [true, false]) {
      for (const input of inputs) {
        const started = performance.now();
        filterUrlQuery(input, pii);
        const elapsed = performance.now() - started;
        assert.ok(elapsed < 500, `${input.slice(0, 12)}... pii=${pii}: ${elapsed} ms`);
      }
    }
  });
});

describe('collectRequestInfo', () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { location: g.location, document: g.document };
  afterEach(() => {
    g.location = saved.location;
    g.document = saved.document;
  });

  function page(href: string, referrer: string) {
    g.location = { href };
    g.document = { referrer };
  }

  it('sends the page URL and the Referer with every query value filtered by default', () => {
    page(
      'https://app.example.com/search?email=a%40b.example&token=T&flag#results?x=1',
      'https://app.example.com/login?next=%2Fsearch&reset_token=R',
    );
    for (const req of [collectRequestInfo(), collectRequestInfo(false)]) {
      assert.equal(req?.url, 'https://app.example.com/search?email=[Filtered]&token=[Filtered]&flag#results?x=[Filtered]');
      assert.equal(req?.headers?.Referer, 'https://app.example.com/login?next=[Filtered]&reset_token=[Filtered]');
      assert.equal(req?.query_string, undefined);
    }
  });

  it('keeps query values with sendDefaultPii, except those of sensitive names', () => {
    page(
      'https://app.example.com/search?email=a%40b.example&token=T&flag#results',
      'https://app.example.com/login?next=%2Fsearch&reset_token=R',
    );
    const req = collectRequestInfo(true);
    assert.equal(req?.url, 'https://app.example.com/search?email=a%40b.example&token=[Filtered]&flag#results');
    assert.equal(req?.headers?.Referer, 'https://app.example.com/login?next=%2Fsearch&reset_token=[Filtered]');
  });
});
