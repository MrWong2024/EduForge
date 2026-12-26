import {
  BadRequestException,
  ConflictException,
  HttpException,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { ExpressAdapter } from '@nestjs/platform-express';
import { AllExceptionsFilter } from './all-exceptions.filter';

describe('AllExceptionsFilter', () => {
  afterEach(() => jest.restoreAllMocks());

  const cooldownDetails = {
    cooldownMs: 300000,
    cooldownSeconds: 300,
    retryAfterMs: 1501,
    retryAfterSeconds: 2,
  };
  const rejoinDetails = {
    classroomId: '0123456789abcdef01234567',
    enrollmentVersion: 1,
  };

  function capture(error: unknown, url = '/synthetic') {
    const adapter = new ExpressAdapter();
    const adapterHost = new HttpAdapterHost();
    adapterHost.httpAdapter = adapter;
    const reply = jest
      .spyOn(adapter, 'reply')
      .mockImplementation(() => undefined);
    const response = {};
    const context = new ExecutionContextHost([
      { originalUrl: url, url },
      response,
    ]);
    new AllExceptionsFilter(adapterHost).catch(error, context);
    return { reply, response };
  }

  it.each([
    ['RECORD_VERSION_CONFLICT', '/synthetic'],
    ['CLASSROOM_TASK_NOT_EMPTY', '/synthetic?expectedVersion=3'],
  ])('projects the request path for %s', (code, path) => {
    const { reply, response } = capture(
      new ConflictException({ code, message: 'public message' }),
      '/synthetic?expectedVersion=3',
    );
    expect(reply).toHaveBeenCalledWith(
      response,
      expect.objectContaining({ code, path }),
      409,
    );
  });

  it.each([
    new Error('synthetic internal detail'),
    new InternalServerErrorException({
      message: 'private',
      code: 'ENROLLMENT_REJOIN_REQUIRED',
      ...rejoinDetails,
    }),
    new InternalServerErrorException('synthetic internal detail'),
    new HttpException(
      { message: 'private', code: 'RECORD_VERSION_CONFLICT' },
      500,
    ),
    new HttpException(
      {
        message: ['synthetic internal detail'],
        code: 'RESET_TOKEN_INVALID',
        extra: 'private',
      },
      503,
    ),
    new HttpException(
      {
        message: 'synthetic internal detail',
        code: 'SUBMISSION_COOLDOWN_ACTIVE',
        ...cooldownDetails,
      },
      500,
    ),
  ])('redacts every server error', (error) => {
    const { reply, response } = capture(error);
    expect(reply).toHaveBeenCalledWith(
      response,
      {
        statusCode: error instanceof HttpException ? error.getStatus() : 500,
        timestamp: expect.any(String) as unknown,
        path: '/synthetic',
        message: 'Internal server error',
      },
      error instanceof HttpException ? error.getStatus() : 500,
    );
  });

  it.each(['RESET_TOKEN_INVALID', 'PASSWORD_POLICY_VIOLATION'])(
    'preserves the explicitly public 400 code %s without other fields',
    (code) => {
      const { reply, response } = capture(
        new BadRequestException({
          message: 'public message',
          code,
          extra: 'private',
          ...cooldownDetails,
          contentRevision: 1,
        }),
      );
      expect(reply).toHaveBeenCalledWith(
        response,
        {
          statusCode: 400,
          timestamp: expect.any(String) as unknown,
          path: '/synthetic',
          message: 'public message',
          code,
        },
        400,
      );
    },
  );

  it.each([
    [
      403,
      'LATE_SUBMISSION_NOT_ALLOWED',
      'Late submission is not allowed for this classroom task',
    ],
    [409, 'COURSE_NOT_EMPTY', '该课程下已有班级记录，不能删除，只能归档'],
    [
      409,
      'CLASSROOM_NOT_EMPTY',
      '该班级已有成员或任务记录，不能删除，只能归档',
    ],
    [
      409,
      'CLASSROOM_TASK_NOT_EMPTY',
      '课堂任务已有作品或 AI 反馈任务，不能删除。',
    ],
    [
      409,
      'PAGE_ACCOUNT_MISMATCH',
      '当前登录账号与此页面不一致，请重新打开页面后再操作。',
    ],
    [
      409,
      'RECORD_VERSION_CONFLICT',
      '记录版本不一致，请核对最新内容后再操作。',
    ],
    [
      409,
      'TEACHER_FEEDBACK_TEXT_CONFLICT',
      '这条教师反馈的正文或建议已被修改，请核对最新内容后再保存。',
    ],
    [
      409,
      'SUBMISSION_REVISION_CONFLICT',
      '作品内容已变化，请查看最新提交并核对草稿后明确继续。',
    ],
  ] as const)(
    'projects only the public code for %s %s and preserves its message',
    (status, code, message) => {
      const { reply, response } = capture(
        new HttpException(
          {
            message,
            code,
            ...cooldownDetails,
            ...rejoinDetails,
            statusCode: 200,
            timestamp: 'private',
            path: '/private',
            reason: 'private',
            expectedVersion: 2,
            currentVersion: 3,
            actualVersion: 3,
            version: 3,
            __v: 3,
            filter: { _id: 'private' },
            record: { name: 'private' },
            stack: 'private',
            contentRevision: 1,
          },
          status,
        ),
      );
      expect(reply).toHaveBeenCalledWith(
        response,
        {
          statusCode: status,
          timestamp: expect.any(String) as unknown,
          path: '/synthetic',
          message,
          code,
        },
        status,
      );
    },
  );

  it.each([
    {
      cooldownMs: 300000,
      cooldownSeconds: 300,
      retryAfterMs: 1501,
      retryAfterSeconds: 2,
      message:
        '提交过于频繁。当前设置的提交冷却时间为 300 秒，请约 2 秒后再试。',
    },
    {
      cooldownMs: 1001,
      cooldownSeconds: 2,
      retryAfterMs: 1001,
      retryAfterSeconds: 2,
      message: '提交过于频繁。当前设置的提交冷却时间为 2 秒，请约 2 秒后再试。',
    },
    {
      cooldownMs: 1,
      cooldownSeconds: 1,
      retryAfterMs: 1,
      retryAfterSeconds: 1,
      message: '提交过于频繁。当前设置的提交冷却时间为 1 秒，请约 1 秒后再试。',
    },
  ])(
    'projects the complete valid cooldown tuple %#',
    ({ message, ...details }) => {
      const { reply, response } = capture(
        new HttpException(
          {
            code: 'SUBMISSION_COOLDOWN_ACTIVE',
            message,
            ...details,
            reason: 'private',
            expectedRevision: 1,
            reviewStartedAt: 'private',
            extra: 'private',
          },
          429,
        ),
      );
      expect(reply).toHaveBeenCalledWith(
        response,
        {
          statusCode: 429,
          timestamp: expect.any(String) as unknown,
          path: '/synthetic',
          message,
          code: 'SUBMISSION_COOLDOWN_ACTIVE',
          ...details,
        },
        429,
      );
    },
  );

  it.each([
    ['missing cooldownMs', { cooldownMs: undefined }],
    ['missing cooldownSeconds', { cooldownSeconds: undefined }],
    ['missing retryAfterMs', { retryAfterMs: undefined }],
    ['missing retryAfterSeconds', { retryAfterSeconds: undefined }],
    ['string cooldownMs', { cooldownMs: '300000' }],
    ['string cooldownSeconds', { cooldownSeconds: '300' }],
    ['string retryAfterMs', { retryAfterMs: '1501' }],
    ['string retryAfterSeconds', { retryAfterSeconds: '2' }],
    ['zero cooldownMs', { cooldownMs: 0 }],
    ['zero cooldownSeconds', { cooldownSeconds: 0 }],
    ['zero retryAfterMs', { retryAfterMs: 0 }],
    ['zero retryAfterSeconds', { retryAfterSeconds: 0 }],
    ['negative milliseconds', { retryAfterMs: -1 }],
    ['fractional milliseconds', { cooldownMs: 300000.5 }],
    ['NaN milliseconds', { retryAfterMs: Number.NaN }],
    ['infinite milliseconds', { cooldownMs: Number.POSITIVE_INFINITY }],
    ['non-number milliseconds', { retryAfterMs: true }],
    ['null milliseconds', { cooldownMs: null }],
  ] as [string, Record<string, unknown>][])(
    'omits all cooldown fields for an invalid tuple: %s',
    (_description, invalidFields) => {
      const { reply, response } = capture(
        new HttpException(
          {
            message: 'public message',
            code: 'SUBMISSION_COOLDOWN_ACTIVE',
            ...cooldownDetails,
            ...invalidFields,
            extra: 'private',
          },
          429,
        ),
      );
      expect(reply).toHaveBeenCalledWith(
        response,
        {
          statusCode: 429,
          timestamp: expect.any(String) as unknown,
          path: '/synthetic',
          message: 'public message',
          code: 'SUBMISSION_COOLDOWN_ACTIVE',
        },
        429,
      );
    },
  );

  it.each([0, 1, Number.MAX_SAFE_INTEGER])(
    'projects only the confirmed classroom and enrollment version %s',
    (enrollmentVersion) => {
      const details = { ...rejoinDetails, enrollmentVersion };
      const message = '你曾被移出该班级，请确认是否重新加入。';
      const code = 'ENROLLMENT_REJOIN_REQUIRED';
      const { reply, response } = capture(
        new ConflictException({
          message,
          code,
          ...details,
          ...cooldownDetails,
          userId: 'private',
          enrollment: { __v: 3 },
          removedAt: 'private',
        }),
      );
      expect(reply).toHaveBeenCalledWith(
        response,
        {
          statusCode: 409,
          timestamp: expect.any(String) as unknown,
          path: '/synthetic',
          message,
          code,
          ...details,
        },
        409,
      );
    },
  );

  it.each([
    { classroomId: undefined },
    { classroomId: 'not-an-id' },
    { classroomId: 123 },
    { enrollmentVersion: undefined },
    { enrollmentVersion: null },
    { enrollmentVersion: '1' },
    { enrollmentVersion: -1 },
    { enrollmentVersion: 1.2 },
    { enrollmentVersion: Number.MAX_SAFE_INTEGER + 1 },
  ])('omits both rejoin fields for invalid details %#', (invalid) => {
    const { reply } = capture(
      new ConflictException({
        code: 'ENROLLMENT_REJOIN_REQUIRED',
        message: 'public message',
        ...rejoinDetails,
        ...invalid,
      }),
    );
    const body: unknown = reply.mock.calls[0][1];
    expect(body).not.toHaveProperty('classroomId');
    expect(body).not.toHaveProperty('enrollmentVersion');
  });

  const publicCodePairs: [number, string][] = [
    [400, 'RESET_TOKEN_INVALID'],
    [400, 'PASSWORD_POLICY_VIOLATION'],
    [403, 'LATE_SUBMISSION_NOT_ALLOWED'],
    [409, 'COURSE_NOT_EMPTY'],
    [409, 'CLASSROOM_NOT_EMPTY'],
    [409, 'CLASSROOM_TASK_NOT_EMPTY'],
    [409, 'PAGE_ACCOUNT_MISMATCH'],
    [409, 'RECORD_VERSION_CONFLICT'],
    [409, 'ENROLLMENT_REJOIN_REQUIRED'],
    [409, 'SUBMISSION_REVISION_CONFLICT'],
    [409, 'TEACHER_FEEDBACK_TEXT_CONFLICT'],
    [429, 'SUBMISSION_COOLDOWN_ACTIVE'],
  ];
  const wrongStatusPairs = publicCodePairs.flatMap(([allowedStatus, code]) =>
    [400, 401, 403, 409, 429]
      .filter((status) => status !== allowedStatus)
      .map((status) => [status, code] as const),
  );

  it.each([
    ...wrongStatusPairs,
    ...[400, 401, 403, 409, 429].map(
      (status) => [status, 'TASK_TEMPLATE_CONTENT_CONFLICT'] as const,
    ),
  ])(
    'does not project a retired or wrong-status code or cooldown fields for %s %s',
    (status, code) => {
      const { reply, response } = capture(
        new HttpException(
          {
            message: 'public message',
            code,
            ...cooldownDetails,
            ...rejoinDetails,
            reason: 'private',
          },
          status,
        ),
      );
      expect(reply).toHaveBeenCalledWith(
        response,
        {
          statusCode: status,
          timestamp: expect.any(String) as unknown,
          path: '/synthetic',
          message: 'public message',
        },
        status,
      );
    },
  );

  it.each([
    'SUBMISSION_REVIEW_STARTED',
    'SUBMISSION_INVALID_STATE',
    'FEEDBACK_PAYLOAD_CONFLICT',
    'ENROLLMENT_REJOIN_REQUIRED ',
  ])('keeps internal conflict code %s and details private', (code) => {
    const { reply, response } = capture(
      new HttpException(
        {
          message: 'conflict message',
          code,
          ...rejoinDetails,
          reason: 'private',
          contentRevision: 2,
          expectedRevision: 1,
          reviewStartedAt: 'private',
        },
        409,
      ),
    );
    expect(reply).toHaveBeenCalledWith(
      response,
      {
        statusCode: 409,
        timestamp: expect.any(String) as unknown,
        path: '/synthetic',
        message: 'conflict message',
      },
      409,
    );
  });

  it('preserves the public duplicate teacher feedback edit message without a code', () => {
    const message =
      '该作品已有相同严重程度和正文的教师反馈，请核对后修改本条反馈。';
    const { reply, response } = capture(new ConflictException(message));

    expect(reply).toHaveBeenCalledWith(
      response,
      {
        statusCode: 409,
        timestamp: expect.any(String) as unknown,
        path: '/synthetic',
        message,
      },
      409,
    );
  });

  it.each([
    new BadRequestException({
      message: 'validation message',
      code: 'INTERNAL_ONLY',
    }),
    new UnauthorizedException({
      message: 'Unauthorized',
      code: 'RESET_TOKEN_INVALID',
    }),
  ])('does not expose unapproved or wrong-status codes', (error) => {
    const { reply } = capture(error);
    expect(reply.mock.calls[0]?.[1]).not.toHaveProperty('code');
  });

  it('preserves existing validation messages', () => {
    const { reply } = capture(
      new BadRequestException({ message: ['first', 'second'] }),
    );
    expect(reply.mock.calls[0]?.[1]).toMatchObject({
      message: 'first; second',
    });
  });

  it('preserves string exception responses without inventing a code', () => {
    const { reply, response } = capture(
      new HttpException('plain message', 418),
    );
    expect(reply).toHaveBeenCalledWith(
      response,
      {
        statusCode: 418,
        timestamp: expect.any(String) as unknown,
        path: '/synthetic',
        message: 'plain message',
      },
      418,
    );
  });
});
