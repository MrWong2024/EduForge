import type { Server } from 'node:http';
import {
  Body,
  Controller,
  Delete,
  Get,
  type INestApplication,
  Patch,
  Query,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { IsString } from 'class-validator';
import request from 'supertest';
import { configureApp } from '../src/app.setup';
import {
  ExpectedVersionDto,
  ExpectedVersionQueryDto,
} from '../src/common/dto/expected-version.dto';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import {
  assertRecordVersion,
  nextRecordVersion,
  requirePersistedRecordVersion,
} from '../src/common/persistence/record-version';

class EditDto extends ExpectedVersionDto {
  @IsString()
  name!: string;
}

const entered = jest.fn();

@Controller('record-version')
class VersionController {
  @Patch()
  edit(@Body() body: EditDto) {
    entered();
    return { expectedVersion: body.expectedVersion, name: body.name };
  }

  @Delete()
  remove(@Query() query: ExpectedVersionQueryDto) {
    entered();
    return { expectedVersion: query.expectedVersion };
  }

  @Patch('match')
  match(@Body() body: ExpectedVersionDto) {
    assertRecordVersion(7, body.expectedVersion);
  }

  @Get('invalid')
  invalid() {
    return requirePersistedRecordVersion('7');
  }

  @Get('overflow')
  overflow() {
    return nextRecordVersion(Number.MAX_SAFE_INTEGER);
  }
}

function expectError(
  body: unknown,
  statusCode: number,
  path: string,
  message: string,
  code?: string,
) {
  if (
    !body ||
    typeof body !== 'object' ||
    !('timestamp' in body) ||
    typeof body.timestamp !== 'string'
  ) {
    throw new Error('Missing error timestamp');
  }
  expect(body).toStrictEqual({
    statusCode,
    timestamp: new Date(body.timestamp).toISOString(),
    path,
    message,
    ...(code ? { code } : {}),
  });
}

describe('record version HTTP contract (isolated)', () => {
  const path = '/api/record-version';
  const invalidVersion = 'expectedVersion must be a non-negative safe integer';
  let fixture: TestingModule | undefined;
  let app: INestApplication<Server> | undefined;
  let server: Server;

  beforeAll(async () => {
    fixture = await Test.createTestingModule({
      controllers: [VersionController],
      providers: [
        AllExceptionsFilter,
        {
          provide: ConfigService,
          useValue: new ConfigService({
            app: { frontendUrl: 'http://127.0.0.1' },
          }),
        },
      ],
    }).compile();
    app = fixture.createNestApplication<INestApplication<Server>>();
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
  });

  afterAll(async () => {
    if (app) await app.close();
    else await fixture?.close();
    if (server) expect(server.listening).toBe(false);
  });

  beforeEach(() => {
    entered.mockClear();
  });

  it.each([0, 1, 25, 9007199254740991])(
    'accepts JSON number %s with a business field',
    async (expectedVersion) => {
      const body = { expectedVersion, name: 'Java' };
      await request(server)
        .patch(path)
        .send(body)
        .timeout(3000)
        .expect(200, body);
      expect(entered).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    {},
    { expectedVersion: null },
    { expectedVersion: '0' },
    { expectedVersion: '' },
    { expectedVersion: -1 },
    { expectedVersion: 1.5 },
    { expectedVersion: true },
    { expectedVersion: false },
    { expectedVersion: [1] },
    { expectedVersion: {} },
    { expectedVersion: 9007199254740992 },
  ])('rejects invalid JSON version %j before handling', async (fields) => {
    const response = await request(server)
      .patch(path)
      .send({ name: 'Java', ...fields })
      .timeout(3000)
      .expect(400);
    expectError(response.body, 400, path, invalidVersion);
    expect(entered).not.toHaveBeenCalled();
  });

  it.each([
    { expectedVersion: 0, name: 1 },
    { expectedVersion: 0, name: 'Java', extra: 1 },
    { expectedVersion: 0, name: 'Java', __v: 0 },
    { expectedVersion: 0, name: 'Java', version: 0 },
    { name: 'Java', __v: 0 },
    { name: 'Java', version: 0 },
  ])('enforces business and whitelist checks for %j', async (body) => {
    await request(server).patch(path).send(body).timeout(3000).expect(400);
    expect(entered).not.toHaveBeenCalled();
  });

  it.each([
    ['0', 0],
    ['1', 1],
    ['25', 25],
    ['9007199254740991', 9007199254740991],
  ])('binds DELETE decimal %s as number %s', async (text, expectedVersion) => {
    await request(server)
      .delete(`${path}?expectedVersion=${text}`)
      .timeout(3000)
      .expect(200, { expectedVersion });
    expect(entered).toHaveBeenCalledTimes(1);
  });

  it.each([
    '',
    '%20',
    '%201',
    '1%20',
    '00',
    '01',
    '+1',
    '%2B1',
    '-1',
    '-0',
    '1.0',
    '1.5',
    '1e3',
    '0x10',
    '9007199254740992',
    'true',
    'null',
    '1&expectedVersion=1',
    '1&expectedVersion=2',
  ])('rejects DELETE expectedVersion=%s before handling', async (value) => {
    const url = `${path}?expectedVersion=${value}`;
    const response = await request(server)
      .delete(url)
      .timeout(3000)
      .expect(400);
    expectError(response.body, 400, url, invalidVersion);
    expect(entered).not.toHaveBeenCalled();
  });

  it.each([
    '',
    '?version=0',
    '?__v=0',
    '?expectedVersion[]=1',
    '?expectedVersion[x]=1',
  ])('rejects missing or structured DELETE versions at %s', async (suffix) => {
    await request(server)
      .delete(path + suffix)
      .timeout(3000)
      .expect(400);
    expect(entered).not.toHaveBeenCalled();
  });

  it('does not substitute a DELETE body for a missing query version', async () => {
    const response = await request(server)
      .delete(path)
      .send({ expectedVersion: 0 })
      .timeout(3000)
      .expect(400);
    expectError(response.body, 400, path, invalidVersion);
    expect(entered).not.toHaveBeenCalled();
  });

  it.each([0, 9007199254740991])(
    'exposes only the confirmed version conflict for expected %s',
    async (expectedVersion) => {
      const url = `${path}/match`;
      const response = await request(server)
        .patch(url)
        .send({ expectedVersion })
        .timeout(3000)
        .expect(409);
      expectError(
        response.body,
        409,
        url,
        '记录版本不一致，请核对最新内容后再操作。',
        'RECORD_VERSION_CONFLICT',
      );
    },
  );

  it.each(['invalid', 'overflow'])(
    'redacts %s as a generic 500',
    async (cause) => {
      const url = `${path}/${cause}`;
      const response = await request(server).get(url).timeout(3000).expect(500);
      expectError(response.body, 500, url, 'Internal server error');
    },
  );
});
