import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

/*
 * The tests have no database, so the rules the database keeps for us are
 * pinned on the schema's text. Whether Postgres really removes the rows is
 * for `prisma db push` and a database to show.
 */

const schema = readFileSync(
  new URL('../prisma/schema.prisma', import.meta.url),
  'utf8',
);

/** The lines of one model's body, each squeezed to single spaces. */
function modelLines(name: string): string[] {
  const body = schema.match(new RegExp(`^model ${name} \\{\\n([^}]*)\\}`, 'm'));
  if (!body?.[1]) {
    throw new Error(`model ${name} is not in the schema`);
  }
  return body[1]
    .split('\n')
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter((line) => line !== '' && !line.startsWith('//'));
}

function field(model: string, name: string): string {
  const line = modelLines(model).find((candidate) =>
    candidate.startsWith(`${name} `),
  );
  if (!line) {
    throw new Error(`${model}.${name} is not in the schema`);
  }
  return line;
}

describe('a device lives and dies with its session (decision 0049)', () => {
  test('the session removes its device when it goes', () => {
    expect(field('Device', 'session')).toBe(
      'session Session @relation(fields: [sessionId], references: [id], onDelete: Cascade)',
    );
  });

  test('a session has one device at most', () => {
    expect(field('Device', 'sessionId')).toContain('@unique');
    expect(field('Session', 'device')).toBe('device Device?');
  });

  test('a deleted user takes their devices with them', () => {
    expect(field('Device', 'user')).toBe(
      'user User @relation(fields: [userId], references: [id], onDelete: Cascade)',
    );
  });

  test('a push token is held by one device at a time', () => {
    expect(field('Device', 'callPushToken')).toContain('@unique');
    expect(field('Device', 'notificationToken')).toContain('@unique');
  });
});
