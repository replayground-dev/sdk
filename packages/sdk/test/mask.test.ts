import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isSecretName,
  maskBody,
  maskFields,
  maskHeaders,
  maskHtml,
  maskJson,
  maskText,
  maskUrl,
  maskValue,
  setMaskedNames,
} from '../dist/mask.js';
import { readNote } from '../dist/read.js';
import { describeQuery, fromMysql, maskParams, maskSql } from '../dist/sql.js';

const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'c2lnbmF0dXJlMTIz'].join('.');

test('hides secrets inside text', () => {
  for (const secret of [
    jwt,
    `sk_live_${'a1'.repeat(12)}`,
    `whsec_${'b2'.repeat(12)}`,
    `ghp_${'c3'.repeat(18)}`,
    'Bearer abcdef123456',
    '$2b$10$abcdefghijklmnopqrstuv',
    '4242 4242 4242 4242',
    'password=hunter2',
    '"apiKey": "abc"',
    'token: abc123',
  ])
    assert.match(maskText(`before ${secret} after`), /^before .*\[masked\] after$/u, secret);
  assert.equal(
    maskText('postgres://app:hunter2@db:5432/app'),
    'postgres://app:[masked]@db:5432/app',
  );
  assert.equal(maskText('/reset?token=abc&page=2'), '/reset?token=[masked]&page=2');
});

test('keeps ordinary values readable', () => {
  for (const text of [
    'dana@acme.test',
    '2026-12-25T10:00:00.000Z',
    '018f3f0a-6d5e-7c3a-9b1d-2f4e6a8c0b1d',
    'Order 1234567890123 shipped',
    'No template named invite',
    '/members?page=2',
    'select * from users where id = $1',
  ])
    assert.equal(maskValue(text), text);
});

test('hides secrets by field name at any depth', () => {
  const masked = maskJson({
    user: { email: 'a@b.c', passwordHash: 'x', password: 'x', list: [{ accessToken: 1 }] },
    isPasswordSet: true,
    cardNumber: '4242',
  });
  assert.deepEqual(JSON.parse(masked), {
    cardNumber: '[masked]',
    isPasswordSet: true,
    user: {
      email: 'a@b.c',
      list: [{ accessToken: '[masked]' }],
      password: '[masked]',
      passwordHash: '[masked]',
    },
  });
});

test('hides secrets in bodies of every type, even when cut off', () => {
  assert.equal(
    maskBody('email=a%40b.c&password=p', 'application/x-www-form-urlencoded'),
    'email = a@b.c\npassword = [masked]',
  );
  assert.doesNotMatch(
    maskBody('{"password":"hunter2","long":"aaa', 'application/json'),
    /hunter2/u,
  );
  assert.doesNotMatch(maskBody('{"long":"aaa","password":"hunt', 'application/json'), /hunt/u);
  const form =
    '--x\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--x\r\nContent-Disposition: form-data; name="email"\r\n\r\na@b.c\r\n--x--';
  const masked = maskBody(form, 'multipart/form-data; boundary=x');
  assert.doesNotMatch(masked, /hunter2/u);
  assert.match(masked, /a@b\.c/u);
});

test('hides headers and links that sign someone in', () => {
  assert.deepEqual(
    maskHeaders({
      accept: '*/*',
      authorization: 'x',
      cookie: 'x',
      'stripe-signature': 'x',
      'x-api-key': 'x',
    }),
    {
      accept: '*/*',
      authorization: '[masked]',
      cookie: '[masked]',
      'stripe-signature': '[masked]',
      'x-api-key': '[masked]',
    },
  );
  assert.equal(
    maskHtml('<a href="https://a.dev/invite/abcdefghijklmnopqrstuvwxyz12">'),
    '<a href="https://a.dev/invite/[masked]">',
  );
});

test('describes queries in words', () => {
  const cases: [string, string, boolean][] = [
    ['select * from "public"."user_roles" where id = $1', 'Read user roles', false],
    ['insert into users (a) values ($1)', 'Added to users', true],
    ['with x as (select 1 from a) update "orders" set a = 1', 'Updated orders', true],
    ['with x as (select 1 from a) select * from x', 'Read a', false],
    ['/* note */ delete from sessions', 'Deleted from sessions', true],
    ['BEGIN', 'Started a transaction', false],
    ['create table a (b int)', 'create table a (b int)', true],
  ];
  for (const [sql, title, write] of cases) {
    const described = describeQuery(sql);
    assert.deepEqual([described.title, described.write], [title, write], sql);
  }
});

test('hides values of secret columns', () => {
  const hidden = (sql: string, values: unknown[]): string[] =>
    maskParams(values, describeQuery(sql));
  assert.deepEqual(
    hidden('insert into "u" ("email", "password_token") values ($1, $2), ($3, lower($4))', [
      'a',
      'b',
      'c',
      'd',
    ]),
    ['a', '[masked]', 'c', '[masked]'],
  );
  assert.deepEqual(hidden('update u set "password" = $1 where "id" = $2', ['x', 7]), [
    '[masked]',
    '7',
  ]);
  assert.deepEqual(hidden('select $1::text as password', ['x']), ['[masked]']);
  assert.doesNotMatch(maskSql("select 1 from u where password = 'hunter2'"), /hunter2/u);
});

test('hides extra names that the developer adds', () => {
  setMaskedNames(['Nickname']);
  assert.match(maskJson({ nickname: 'x' }), /masked/u);
  setMaskedNames([]);
});

test('hides secrets that are colored, quoted or cut in a terminal line', () => {
  for (const line of [
    "{ password: \u001b[32m'hunter2 x'\u001b[39m }",
    'password: "hunter2\\" hunter2"',
    'password="hunter2 hunter2',
    "session_id: 'hunter2'",
    'postgres://app:hunter2@db/app and otp=hunter2',
  ])
    assert.doesNotMatch(maskText(line), /hunter2/u, line);
});

test('keeps the names of functions in a stack readable', () => {
  const stack = 'at resolveDispatcherFromContext (/app/src/recalculateTotalsForOrder.ts:12:3)';
  assert.equal(maskText(stack), stack);
  assert.equal(
    maskText('call re_calculate_everything_here now'),
    'call re_calculate_everything_here now',
  );
  assert.equal(maskText(`key re_${'aB3'.repeat(8)}`), 'key [masked]');
});

test('hides tokens in the path of an address, and keeps ordinary ids', () => {
  for (const [address, shown] of [
    ['/invite/V1StGXR8Z5jdHi6BmyT01234', '/invite/[masked]'],
    [
      'https://hooks.slack.test/services/T01/B01/a1B2c3D4e5F6g7H8i9J0k1L2?x=1',
      'https://hooks.slack.test/services/T01/B01/[masked]?x=1',
    ],
    ['/users/018f3f0a-6d5e-7c3a-9b1d-2f4e6a8c0b1d', undefined],
    ['/users/507f1f77bcf86cd799439011', undefined],
    ['/blog/what-we-learned-in-2024-about-queues', undefined],
  ] as const)
    assert.equal(maskUrl(address), shown ?? address);
});

test('hides secrets in bodies that come without their type', () => {
  const form = '--x\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--x--';
  assert.doesNotMatch(maskBody(form, ''), /hunter2/u);
  assert.equal(
    maskBody('grant_type=authorization_code&code=ab12cd34', ''),
    'grant_type = authorization_code\ncode = [masked]',
  );
  assert.equal(maskBody('1 + 1 = 2', ''), '1 + 1 = 2');
});

test('hides fields of JSON that is cut off or inside other JSON', () => {
  const user = { ssn: '123-45-6789', pin: 4321, pass: 'hunter2', bio: 'x'.repeat(2000) };
  const cut = JSON.stringify(user).slice(0, 1000);
  for (const text of [
    maskValue(cut),
    maskJson({ body: cut }),
    maskJson({ body: JSON.stringify(user) }),
    maskJson({ body: JSON.stringify({ inner: JSON.stringify(user) }) }),
  ])
    assert.doesNotMatch(text, /123-45|4321|hunter2/u);
  const plain = '{ "seats": 4, "name": "Dana" }';
  assert.equal(JSON.parse(maskJson({ body: plain })).body, plain);
});

test('hides a password whose quotes are escaped once more', () => {
  const inner = JSON.stringify({ password: 'hun"ter2x', email: 'a@b.c' });
  for (const text of [JSON.stringify({ body: inner }), JSON.stringify(JSON.stringify(inner))]) {
    assert.doesNotMatch(maskText(`Got ${text}`), /hun|ter2x/u);
    assert.match(maskText(`Got ${text}`), /a@b\.c/u);
  }
});

test('shows a date that is not valid', () => {
  assert.equal(maskValue(new Date(Number.NaN)), 'Invalid Date');
});

test('hides the last field of a form that was cut off', () => {
  const head = 'Content-Disposition: form-data; name=';
  const masked = maskBody(
    `--x\r\n${head}"email"\r\n\r\na@b.c\r\n--x\r\n${head}"password"\r\n\r\nhunter`,
    'multipart/form-data; boundary=x',
  );
  assert.match(masked, /a@b\.c/u);
  assert.doesNotMatch(masked, /hunter/u);
});

test('hides values that are written into the SQL', () => {
  for (const [sql, isMysql] of [
    [
      "insert into users (email, password) values ('a@b.c', 'hunter2'), ('b@b.c', 'it''s, hunter2')",
      false,
    ],
    ["select 1 from users where password in ('x', 'hunter2') and id = 1", false],
    ["select 1 from users where password <> 'hunter2", false],
    ['insert into `users` (`email`, `password`) values ("a@b.c", "a\\"b, hunter2")', true],
    ['select 1 from users where `password` = "a\\" hunter2"', true],
  ] as const)
    assert.doesNotMatch(maskSql(sql, isMysql), /hunter2/u, sql);
  const kept = "insert into users (email, password) values ('a@b.c', $1)";
  assert.equal(maskSql(kept), kept);
});

test('keeps the names of columns that are compared with a secret column', () => {
  for (const [sql, isMysql] of [
    ['select 1 from a join b on a.session_id = b.session_id', false],
    ['select 1 from "a" join "b" on "a"."token" = "b"."token"', false],
    ['select 1 from `a` join `b` on `a`.`token` = `b`.`token`', true],
    ['update users set token = null, password = crypt($1, password)', false],
    [
      'insert into s (token) values ($1) on conflict (token) do update set token = excluded.token',
      false,
    ],
    ["select 1 from a where note = 'it''s' and a.token = b.token", false],
  ] as const)
    assert.equal(maskSql(sql, isMysql), sql);
  // Outside a comparison of columns, the same text is a secret.
  for (const [sql, isMysql] of [
    ['select 1 where password = hunter2', false],
    ['select 1 /* password=hunter2.x */', false],
    ['select 1 -- password=hunter2.x', false],
    ["select 1 where note = 'password=hunter2.x'", false],
    ['select $$password=hunter2.x$$', false],
    ['select 1 where password = "hunter2.x"', true],
    // Where a text ends is easy to get wrong in each of these.
    ["select E'it\\'s password=hunter2.x'", false],
    ["select 'a\\', 'password=hunter2.x'", false],
    ["select 1 as \"user's\", 'password=hunter2.x'", false],
    ['select $b1$password=hunter2.x$b1$', false],
    ['select 1 /* a /* b */ password=hunter2.x */', false],
    ['select 1 # password=hunter2.x', true],
    ["select 'cookie: abc'\n, 'password=hunter2.x'", false],
    ["select 'password=hunter2.x", false],
  ] as const)
    assert.doesNotMatch(maskSql(sql, isMysql), /hunter2/u, sql);
});

test('finds secret values behind the question marks of MySQL', () => {
  const hidden = (sql: string, values: unknown[]): string[] => {
    return maskParams(values, describeQuery(fromMysql(sql)));
  };
  assert.deepEqual(hidden("select '?' from `u` where `id` = ? and `password` = ?", [1, 'x']), [
    '1',
    '[masked]',
  ]);
  assert.deepEqual(hidden('insert into `u` (`email`, `password`) values (?, ?)', ['a', 'x']), [
    'a',
    '[masked]',
  ]);
  const [rows = ''] = hidden('insert into u (email, password) values ?', ['[["a","x"],["b","y"]]']);
  assert.deepEqual(JSON.parse(rows), [
    ['a', '[masked]'],
    ['b', '[masked]'],
  ]);
  assert.deepEqual(hidden('insert into u (email, password) values ?', ['[["a","x"],["b"']), [
    '[masked]',
  ]);
});

test('hides values that share a comparison with a secret column', () => {
  const cases: readonly (readonly [sql: string, hidden: readonly number[]])[] = [
    ['select id from users where email = $2 and password = crypt($1, password)', [1]],
    ["update users set password = crypt($1, gen_salt('bf')) where id = $2", [1]],
    ["insert into users (email, password) values ($1, crypt($2, gen_salt('bf')))", [2]],
    ['select id from users where $1 = password and id = $2', [1]],
    ['select id from invites where lower(token) = lower($1) limit $2', [1]],
    ['select id from invites where token::text = $1 or id = $2', [1]],
    ['insert into tokens (user_id, token) select id, $1 from users where id = $2', [1]],
    ['select id from tokens t where t.id = $1 and t.token = any($2) order by id', [2]],
    ['update users set (id, password) = (select $1, $2) where id = $3', [1, 2]],
    ['update users set password = case when id = $1 and true then $2 end where id = $3', [1, 2]],
    ['select id from tokens where tokens.user_id = $1', []],
    ['select id from users where token between $1 and $2 and id = $3', [1, 2]],
    ["select id from users where data->>'password' = $1 and data->>'plan' = $2", [1]],
    ["update users set data = jsonb_build_object('password', $1::text) where id = $2", [1]],
    ["select '--' as x from users where password = $1", [1]],
    ["select 1 /* it's */ from users where password = $1 -- it's\n and id = $2", [1]],
    ['select id from users where token_expires_at > $1 and session_count > $2', []],
    ['select $1::text as password, $2 as name', [1]],
    [
      'insert into users (id, password) values ($1, $2) on conflict (id) do update set password = $3, name = $4',
      [2, 3],
    ],
    ['select id from users where (name = $1 or name = $2) and (id = $3 and pin = $4)', [4]],
    ['select id from s where session_id in (select session_id from e where path = $1)', []],
    ['with e as (select session_id from s where path ~* $1) select session_id from e', []],
    ['select id from u where token = (select token from r where name = $1 limit $2)', []],
    ['select id from u where id in (select id from r where a = $1 and token = $2)', [2]],
    ['select id from u where token = (select $1)', [1]],
    ['select id from u where token = (select v from (select $1 as v) q)', [1]],
    ['select id from u where token = (select v from (select $1 as v) q where v <> $2)', [1]],
    ['select id from u where token = (select h from (values ($1)) as t(h))', [1]],
    ["select id from u where token = (select digest from digest($1, 'sha256') digest)", [1]],
  ];
  for (const [sql, hidden] of cases) {
    const masked = maskParams(['v1', 'v2', 'v3', 'v4'], describeQuery(sql));
    assert.deepEqual(
      masked.flatMap((value, index) => (value === '[masked]' ? [index + 1] : [])),
      hidden,
      sql,
    );
  }
  for (const [sql, isMysql] of [
    ["update users set password = crypt('hunter2', gen_salt('bf'))", false],
    ["select id from users where lower('hunter2') = lower(token)", false],
    ["select id from users where password = E'a\\'hunter2'", false],
    ['select id from users where password = $x$hunter2$x$', false],
    ['select id from users where password = concat("a", "hunter2")', true],
  ] as const)
    assert.doesNotMatch(maskSql(sql, isMysql), /hunter2/u, sql);
});

test('hides values of SQL that is too long to read to its end', () => {
  const rows = Array.from({ length: 6000 }, (_, row) => `($${row * 2 + 1}, $${row * 2 + 2})`);
  const read = describeQuery(`insert into users (email, password) values ${rows.join(', ')}`);
  const masked = maskParams(
    Array.from({ length: 12_000 }, () => 'hunter2'),
    read,
  );
  assert.equal(masked[0], 'hunter2');
  assert.equal(masked[1], '[masked]');
  assert.equal(masked.at(-1), '[masked]');
});

test('knows more names of secrets, and keeps names that explain things', () => {
  const names =
    'pwd pin jwt session sid auth bearer verificationCode mfaCode recoveryCodes securityCode user_password_hash refresh_token';
  for (const name of names.split(' ')) assert.equal(isSecretName(name), true, name);
  const kept =
    'passengerName tokenExpiresAt sessionCount authProvider countryCode errorCode statusCode spinner';
  for (const name of kept.split(' ')) assert.equal(isSecretName(name), false, name);
});

test('hides a code that lets someone in, and keeps error codes', () => {
  for (const value of ['482913', 482913, '4/0AbCdEfG1234', 'hunter2x', ['11112222']])
    assert.match(maskJson({ code: value }), /\[masked\]/u, String(value));
  for (const value of [
    { code: 'US' },
    { code: 200 },
    { code: 'ECONNREFUSED', message: 'no' },
    { code: '23505', detail: 'Key exists', severity: 'ERROR' },
    { error: { code: 'E11000', message: 'duplicate' } },
  ])
    assert.doesNotMatch(maskJson(value), /masked/u, JSON.stringify(value));
  assert.match(
    maskBody('code=482913&a=1', 'application/x-www-form-urlencoded'),
    /code = \[masked\]/u,
  );
  const read = describeQuery('select id from logins where code = $1 and country = $2');
  assert.deepEqual(maskParams(['482913', '482913'], read), ['[masked]', '482913']);
  assert.deepEqual(maskParams(['US', 'US'], read), ['US', 'US']);
});

test('hides secrets in log lines', () => {
  const lines: readonly (readonly [text: string, shown: string])[] = [
    ['Authorization: Token abc def', 'Authorization: [masked]'],
    ['cookie: theme=dark; sid=1; x="y"\nnext line', 'cookie: [masked]\nnext line'],
    ['with pwd=hunter2x now', 'with pwd=[masked] now'],
    ["Map(1) { 'password' => 'a b' }", "Map(1) { 'password' => [masked] }"],
    [
      'https://x.dev/f?sv=2022&sig=aGVsbG9&pwd=a',
      'https://x.dev/f?sv=2022&sig=[masked]&pwd=[masked]',
    ],
    ['Query: select $1 -- params: ["a", "b"]', 'Query: select $1 -- params: [masked]'],
    [
      'Failed query: select $1\nparams: a\nb,c\n    at run (/app/src/db.ts:1:2)',
      'Failed query: select $1\nparams: [masked]\n    at run (/app/src/db.ts:1:2)',
    ],
    ['postgres://u:p@ss/word9@h/db', 'postgres://u:[masked]@h/db'],
    ['# pass 12, fail 0, design=new', '# pass 12, fail 0, design=new'],
  ];
  for (const [text, shown] of lines) assert.equal(maskText(text), shown);
});

test('knows the shapes of more keys', () => {
  // Written in parts, so scanners of repositories do not take them for real ones.
  for (const key of [
    `SG.${'aB3'.repeat(7)}.${'cD4'.repeat(12)}`,
    `GOCSPX-${'aB3'.repeat(8)}`,
    `ya29.${'aB3'.repeat(10)}`,
    `xapp-1-A012-${'a1'.repeat(12)}`,
    `hf_${'aBc'.repeat(11)}`,
    `wJalrXUtnFEMI/K7MDENG/bPxRfi${'CYEXAMPLEKEY'}`,
  ])
    assert.equal(maskText(`the key ${key} is used`), 'the key [masked] is used');
  for (const text of [
    'commit 2fd4e1c67a2d28fced849ee1bb76e7391b93eb12',
    '/home/dana/Projects/app2/src/components/Table2 broke',
    'file:///app/node_modules/.pnpm/next@16.1.0_react@19/node_modules/next/dist/index.js:1:2',
  ])
    assert.equal(maskText(text), text);
});

test('hides tokens in addresses anywhere in a text', () => {
  for (const [text, shown] of [
    [
      'sent to https://discord.com/api/webhooks/1234/aBcDeFgHiJkLmN0123456789 ok',
      'sent to https://discord.com/api/webhooks/1234/[masked] ok',
    ],
    [
      'at https://api.telegram.org/bot123456:AAHdqTcvCH1vGWJxfSeofSAs0/sendMessage',
      'at https://api.telegram.org/[masked]/sendMessage',
    ],
    ['open /reset-password/a1b2c3d4 now', 'open /reset-password/[masked] now'],
    ['open /magic/QwErTyUi', 'open /magic/[masked]'],
    ['/verify/email', '/verify/email'],
    ['/invites/new', '/invites/new'],
    ['/invites/42', '/invites/42'],
    ['/users/abc12345', '/users/abc12345'],
    ['<p>ok</p></div>', '<p>ok</p></div>'],
  ] as const)
    assert.equal(maskText(text), shown);
});

test('a new name also counts for what was read before', () => {
  const ask = (at: number): string =>
    JSON.stringify(
      readNote(
        [
          1,
          1,
          0,
          'query',
          1,
          2,
          ['select id from a where badge = $1', [`v${at}`], 1],
          undefined,
          undefined,
          false,
        ],
        'p',
        0,
      ),
    );
  const line = 'badge=v0 for Badge Number';
  assert.match(ask(1), /v1/u);
  assert.equal(maskText(line), line);
  setMaskedNames(['badge']);
  try {
    assert.doesNotMatch(ask(2), /v2/u);
    assert.equal(maskText(line), 'badge=[masked] for Badge Number');
  } finally {
    setMaskedNames([]);
  }
  assert.match(ask(3), /v3/u);
  assert.equal(maskText(line), line);
});

test('hides what signs in behind a link that is written for HTML', () => {
  for (const name of ['code', 'state', 'signature', 'X-Amz-Signature', 'oobCode', 'token'])
    for (const and of ['&', '&amp;', '&#38;', '&#x26;'])
      assert.doesNotMatch(
        maskHtml(`<a href="https://x.dev/cb?a=1${and}${name}=Zq81xKpL0w">go</a>`),
        /Zq81/u,
        `${and}${name}`,
      );
});

test('does not take a line of code for an address', () => {
  const line = "const path = url.split('?')[0]; if (!path) { response.statusCode = 404; }";
  for (const code of [line, line.replaceAll(' ', '')]) assert.equal(maskText(code), code);
  assert.equal(maskText('/a?state[token]=abcdef'), '/a?state[token]=[masked]');
});

test('keeps timestamps, ids and paths as they are', () => {
  const id = '018f3f0a-6d5e-7c3a-9b1d-2f4e6a8c0b1d';
  const kept: Record<string, unknown> = {
    at: '2026-12-25T10:11:12.123456+00:00',
    at_zone: '2026-12-25T10:11:12.123456789+05:30',
    day: '2026-12-25 10:11:12.123456+00',
    days: '2026-12-25 2026-12-26',
    milliseconds: 1735121234563,
    milliseconds_text: '1735121234563',
    microseconds: '1735121234567890',
    file_path: `/data/uploads/9f8e7d6c5b4a39281706f5e4d3c2b1a0`,
    path: `workspaces/${id}/files/Report-2026_final.v2.pdf`,
    source: '/srv/app/uploads/2026/12/25/report-final-v2.pdf',
    storageKey: `attachments/2026/12/${id}/screenshot1.png`,
    sessionId: id,
    token_id: id,
    windows: 'C:\\Users\\dana\\projects\\app2\\uploads\\report1.pdf',
  };
  assert.deepEqual(maskFields(kept), kept);
  for (const [name, value] of Object.entries(kept))
    // Without its name, this could just as well be the address of an invite.
    if (name !== 'file_path') assert.equal(maskValue(value), String(value));
  const read = describeQuery('select 1 from sessions where session_id = $1 and at > $2');
  assert.deepEqual(maskParams([id, kept['at']], read), [id, kept['at']]);
  assert.deepEqual(maskParams(['hunter2x', kept['at']], read), ['[masked]', kept['at']]);
  for (const text of [
    '/items?primaryKey=id&sortKey=created_at',
    `job started, sessionId=${id}`,
    `{"sessionId":"${id}","at":"2026-12-25T10:11:12.123456+00:00"`,
    '/reports/2026-12-25T10:11:12.123456Z/items',
  ])
    assert.equal(maskText(text), text);
  assert.equal(
    maskUrl(`/runs/2026-12-25T10:11:12.123456Z?sessionId=${id}`),
    `/runs/2026-12-25T10:11:12.123456Z?sessionId=${id}`,
  );
});

test('still hides secrets that look a little like timestamps, ids and paths', () => {
  const random = 'q8ZkT3vX1mN7bR5cL9wE2yU4iO6pA0sD';
  for (const [value, name] of [
    [random, 'value'],
    [`${random}/x`, 'value'],
    ['/q8ZkT3vX1mN7bR5cL/9wE2yU4iO6pA0sDfG3h=', 'value'],
    ['wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'value'],
    [`2026-12-25T10:11:12.123456${random}`, 'value'],
    ['hunter2', 'sessionId'],
    ['018f3f0a-6d5e-7c3a-9b1d-2f4e6a8c0b1d', 'token'],
    ['sk_live_abcdefghijklmnop1234', 'path'],
    [`https://x.test/reset/${random}`, 'path'],
  ] as const)
    assert.match(maskJson({ [name]: value }), /masked/u, `${name} ${value}`);
  for (const text of [
    '/cb?code=4/0AbCdEfG1234&state=af0ifjsldkj1',
    '/maps?key=a1B2c3D4e5F6g7',
    '/f?apiKey=short&X-Amz-Signature=abc',
    '/f?session=abc',
  ])
    assert.doesNotMatch(maskText(text), /AbCd|af0i|a1B2|short|=abc/u, text);
  // Ids that are not a UUID may be the way in, or belong to a person.
  for (const [name, value] of [
    ['session_id', 'abcdefghijkl'],
    ['session_id', '482913'],
    ['passport_id', '12345678'],
    ['otp_id', '482913'],
  ] as const) {
    assert.match(maskJson({ [name]: value }), /masked/u, name);
    const read = describeQuery(`select 1 from s where ${name} = $1`);
    assert.deepEqual(maskParams([value], read), ['[masked]'], name);
    assert.doesNotMatch(maskSql(`select 1 from s where ${name} = '${value}'`), /'\w{6,}'/u, name);
  }
  const own = describeQuery('select 1 from s where token = $1 or $1 = session_id');
  assert.deepEqual(maskParams(['018f3f0a-6d5e-7c3a-9b1d-2f4e6a8c0b1d'], own), ['[masked]']);
  // Fields that hold an address are not files.
  for (const [name, value] of [
    ['path', '/invite/q8ZkT3vX1mN7'],
    ['path', `/s/${random}`],
    ['path', '/x.php?token=abc123def'],
    ['file_path', '/invite/q8ZkT3vX1mN7'],
    ['file_path', '/x.php?token=abc123def'],
  ] as const)
    assert.match(maskJson({ [name]: value }), /masked/u, `${name} ${value}`);
  for (const query of [
    'key=supersecretword',
    'sessionKey=abc',
    'encryption_key=abcdefg',
    'user_code=ABCD-EFGH',
    'oauth_state=xyzxyz',
    'hash_key=q1w2e3',
    'code=ABCDEF',
  ])
    assert.match(maskText(`/f?${query}`), /=\[masked\]$/u, query);
  setMaskedNames(['sessionId']);
  try {
    assert.match(maskJson({ sessionId: '018f3f0a-6d5e-7c3a-9b1d-2f4e6a8c0b1d' }), /masked/u);
  } finally {
    setMaskedNames([]);
  }
});

test('stays fast on hostile input of the largest size', { timeout: 120_000 }, () => {
  const long = (part: string): string => part.repeat(Math.ceil(250_000 / part.length));
  for (const text of [
    long('a'),
    `x: ${long('a-')}`,
    long('password='),
    `password${long(' ')}`,
    `password="${long('\\')}`,
    long('password\\":\\"a'),
    `password\\":\\"${long('\\')}`,
    `[${long('"pin":1,')}`,
    long('a=b&'),
    `?${long('a&')}`,
    long('?a'),
    long('1 '),
    `http://${long('a/')}`,
    `${long('a.')}://`,
    long('eyJaaaaaaaaaa.'),
    long('bearer '),
    long('-----BEGIN PRIVATE KEY-----'),
    long('name="a"\r\n'),
    long('"a":"b",'),
    `select ${long('(')}`,
    `insert into a ${long('(')}`,
    `insert into a (${long('b,')}) values (${long("'")}`,
    `insert into a (password) values ${long("('a'),")}`,
    `password in ${long("'a',")}`,
    long('/*'),
    long('?'),
    long('verif'),
    long('two_factor_'),
    long('cookie: '),
    `Failed query${long('\nparams: a')}`,
    long(' -- params: ['),
    long('/token'),
    long('a://b:'),
    long(`${'aB3+'.repeat(9)}aB3 `),
    `select ${'('.repeat(100_000)}${'$1,'.repeat(16_000)}${')'.repeat(100_000)}`,
    `select a where ${long('token=$1 and ')}`,
  ]) {
    const started = performance.now();
    maskText(text);
    maskValue(text);
    maskHtml(text);
    maskUrl(text);
    for (const type of ['application/json', 'multipart/form-data; boundary=x'])
      maskBody(text, type);
    describeQuery(text);
    describeQuery(fromMysql(text));
    maskSql(text);
    maskSql(text, true);
    // Seconds only when the time grows with the square of the length. Normally far below one.
    const spent = performance.now() - started;
    assert.ok(spent < 10_000, `${text.slice(0, 30)} took ${spent} ms`);
  }
});
