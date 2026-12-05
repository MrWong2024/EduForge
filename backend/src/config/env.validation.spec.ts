import { envValidationSchema } from './env.validation';

const baseEnv = {
  NODE_ENV: 'test',
  MONGO_URI: 'mongodb://127.0.0.1:1/ai_feedback_unit',
};

function validate(overrides: Record<string, unknown> = {}) {
  const result = envValidationSchema.validate({ ...baseEnv, ...overrides });
  return {
    error: result.error,
    value: result.value as Record<string, unknown>,
  };
}

describe('Backend port env validation (no I/O)', () => {
  it.each(['4100', 'not-a-port'])(
    'accepts retired PORT as an unknown setting (%s)',
    (port) => {
      const result = validate({ PORT: port });

      expect(result.error).toBeUndefined();
      expect(result.value.PORT).toBe(port);
    },
  );

  it('preserves BACKEND_PORT conversion and port validation', () => {
    const valid = validate({ BACKEND_PORT: '5100' });
    expect(valid.error).toBeUndefined();
    expect(valid.value.BACKEND_PORT).toBe(5100);

    expect(validate({ BACKEND_PORT: 65536 }).error?.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: ['BACKEND_PORT'] }),
      ]),
    );
  });
});

describe('AI feedback item limit env validation (no I/O)', () => {
  it('defaults to two items', () => {
    const result = validate();

    expect(result.error).toBeUndefined();
    expect(result.value.AI_FEEDBACK_MAX_ITEMS).toBe(2);
  });

  it.each([
    [1, 1],
    [2, 2],
    ['1', 1],
    ['2', 2],
  ])('accepts %p as %p', (input, expected) => {
    const result = validate({ AI_FEEDBACK_MAX_ITEMS: input });

    expect(result.error).toBeUndefined();
    expect(result.value.AI_FEEDBACK_MAX_ITEMS).toBe(expected);
  });

  it.each([0, 3, 4, 5, 6, 7, 8, 9, 10, 1.5, '3', '10', 'invalid'])(
    'rejects invalid item limit %p',
    (input) => {
      expect(validate({ AI_FEEDBACK_MAX_ITEMS: input }).error?.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ['AI_FEEDBACK_MAX_ITEMS'] }),
        ]),
      );
    },
  );
});

describe('Retired role enforcement env configuration (no I/O)', () => {
  it('does not supply a default for the retired key', () => {
    const result = validate();

    expect(result.error).toBeUndefined();
    expect(result.value).not.toHaveProperty('AUTHZ_ENFORCE_ROLES');
  });

  it.each(['false', 'obsolete'])(
    'accepts the retired key as an unknown setting (%s)',
    (value) => {
      const result = validate({ AUTHZ_ENFORCE_ROLES: value });

      expect(result.error).toBeUndefined();
      expect(result.value.AUTHZ_ENFORCE_ROLES).toBe(value);
    },
  );
});

describe('Mail env validation (no external I/O)', () => {
  const smtpEnv = {
    MAIL_PROVIDER: 'smtp',
    MAIL_FROM: 'sender@example.invalid',
    SMTP_HOST: 'smtp.example.invalid',
    SMTP_USER: 'synthetic-user',
    SMTP_PASS: 'synthetic-smtp-password',
  };

  it.each([undefined, 'log'])(
    'accepts provider=%p without sender or SMTP configuration',
    (provider) => {
      const result = validate(
        provider === undefined ? {} : { MAIL_PROVIDER: provider },
      );

      expect(result.error).toBeUndefined();
      expect(result.value.MAIL_PROVIDER).toBe('log');
      for (const key of ['MAIL_FROM', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']) {
        expect(result.value).not.toHaveProperty(key);
      }
    },
  );

  it('accepts SMTP with the required fields and supplies existing defaults', () => {
    const result = validate(smtpEnv);

    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({
      ...smtpEnv,
      MAIL_FROM_NAME: 'EduForge',
      SMTP_PORT: 465,
      SMTP_SECURE: 'true',
    });
  });

  it('preserves explicit SMTP sender, port and secure settings', () => {
    const result = validate({
      ...smtpEnv,
      MAIL_FROM_NAME: 'Custom sender',
      SMTP_PORT: '587',
      SMTP_SECURE: 'false',
    });

    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({
      MAIL_FROM_NAME: 'Custom sender',
      SMTP_PORT: 587,
      SMTP_SECURE: 'false',
    });
  });

  it.each(['MAIL_FROM', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'])(
    'requires %s for SMTP',
    (key) => {
      const result = validate({ ...smtpEnv, [key]: undefined });

      expect(result.error).toBeDefined();
      expect(result.error?.message).toContain(key);
    },
  );

  it.each(['log', 'smtp'])('rejects an invalid sender for %s', (provider) => {
    const result = validate({
      ...smtpEnv,
      MAIL_PROVIDER: provider,
      MAIL_FROM: 'not-an-email',
    });

    expect(result.error?.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: ['MAIL_FROM'], type: 'string.email' }),
      ]),
    );
  });

  it.each(['none', 'disabled', 'unsupported-provider', ''])(
    'rejects unsupported mail provider %p',
    (provider) => {
      expect(validate({ MAIL_PROVIDER: provider }).error).toBeDefined();
    },
  );
});

describe('AI Feedback env validation (no external I/O)', () => {
  it('leaves retired automatic submission variables unknown without defaults or validation', () => {
    expect(validate().value).not.toHaveProperty('AI_FEEDBACK_AUTO_ON_SUBMIT');
    expect(validate().value).not.toHaveProperty(
      'AI_FEEDBACK_AUTO_ON_FIRST_ATTEMPT_ONLY',
    );
    const result = validate({
      AI_FEEDBACK_AUTO_ON_SUBMIT: 'obsolete',
      AI_FEEDBACK_AUTO_ON_FIRST_ATTEMPT_ONLY: 'obsolete',
    });
    expect(result.error).toBeUndefined();
  });

  it('defaults to stub without real API keys and supplies all worker defaults', () => {
    const result = validate();

    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({
      AI_FEEDBACK_PROVIDER: 'stub',
      AI_FEEDBACK_WORKER_ENABLED: false,
      AI_FEEDBACK_WORKER_INTERVAL_MS: 10000,
      AI_FEEDBACK_WORKER_BATCH_SIZE: 5,
    });
  });

  it('allows stub with blank keys even when the worker is enabled', () => {
    expect(
      validate({
        AI_FEEDBACK_PROVIDER: 'stub',
        BAILIAN_API_KEY: '',
        AI_FEEDBACK_WORKER_ENABLED: 'true',
      }).error,
    ).toBeUndefined();
  });

  it('accepts Bailian with its own key without enabling the worker', () => {
    const result = validate({
      AI_FEEDBACK_PROVIDER: 'bailian',
      BAILIAN_API_KEY: 'synthetic-unit-key',
    });
    expect(result.error).toBeUndefined();
    expect(result.value.AI_FEEDBACK_WORKER_ENABLED).toBe(false);
    expect(result.value.BAILIAN_MODEL).toBe('qwen-plus');
  });

  it('preserves an explicitly configured nonblank Bailian model', () => {
    const model = ' synthetic-model-v1 ';
    const result = validate({
      AI_FEEDBACK_PROVIDER: 'bailian',
      BAILIAN_API_KEY: 'synthetic-unit-key',
      BAILIAN_MODEL: model,
    });
    expect(result.error).toBeUndefined();
    expect(result.value.BAILIAN_MODEL).toBe(model);
  });

  it.each(['', ' \t '])('rejects a blank Bailian model (%p)', (model) => {
    const result = validate({
      AI_FEEDBACK_PROVIDER: 'bailian',
      BAILIAN_API_KEY: 'synthetic-unit-key',
      BAILIAN_MODEL: model,
    });
    expect(result.error?.details[0]?.path).toEqual(['BAILIAN_MODEL']);
  });

  it.each([undefined, '', ' \t '])(
    'rejects a missing or blank Bailian key (%p)',
    (key) => {
      const result = validate({
        AI_FEEDBACK_PROVIDER: 'bailian',
        BAILIAN_API_KEY: key,
        AI_FEEDBACK_WORKER_ENABLED: 'false',
      });
      expect(result.error).toBeDefined();
      expect(result.error?.message).toContain('BAILIAN_API_KEY');
    },
  );

  it.each(['unsupported-provider', ''])(
    'rejects an invalid provider (%p)',
    (provider) => {
      const result = validate({ AI_FEEDBACK_PROVIDER: provider });
      expect(result.error).toBeDefined();
      expect(
        result.error?.details.some(
          (detail) => detail.path[0] === 'AI_FEEDBACK_PROVIDER',
        ),
      ).toBe(true);
    },
  );

  it.each(['true', 'false'])(
    'converts worker enabled=%s and numeric values',
    (enabled) => {
      const result = validate({
        AI_FEEDBACK_WORKER_ENABLED: enabled,
        AI_FEEDBACK_WORKER_INTERVAL_MS: '1',
        AI_FEEDBACK_WORKER_BATCH_SIZE: '3',
      });

      expect(result.error).toBeUndefined();
      expect(result.value).toMatchObject({
        AI_FEEDBACK_WORKER_ENABLED: enabled === 'true',
        AI_FEEDBACK_WORKER_INTERVAL_MS: 1,
        AI_FEEDBACK_WORKER_BATCH_SIZE: 3,
      });
    },
  );

  it.each(['yes', '1', '', 1])(
    'rejects invalid worker boolean %p',
    (enabled) => {
      expect(
        validate({ AI_FEEDBACK_WORKER_ENABLED: enabled }).error,
      ).toBeDefined();
    },
  );

  describe.each([
    'AI_FEEDBACK_WORKER_INTERVAL_MS',
    'AI_FEEDBACK_WORKER_BATCH_SIZE',
  ])('%s', (key) => {
    it.each([0, -1, 1.5, 'invalid', '', Infinity])(
      'rejects non-positive or non-integer values (%p)',
      (value) => {
        const result = validate({ [key]: value });

        expect(result.error).toBeDefined();
        expect(
          result.error?.details.some((detail) => detail.path[0] === key),
        ).toBe(true);
      },
    );
  });
});

describe('A2 input/output limits (no I/O)', () => {
  it('supplies byte/output defaults and ignores obsolete settings', () => {
    const result = validate({
      AI_FEEDBACK_MAX_CODE_CHARS: 'obsolete',
      BAILIAN_MAX_RETRIES: 'obsolete',
    });
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({
      AI_FEEDBACK_MAX_INPUT_BYTES: 65536,
      AI_FEEDBACK_MAX_OUTPUT_TOKENS: 2048,
    });
  });
  it.each([
    ['AI_FEEDBACK_MAX_INPUT_BYTES', 16383],
    ['AI_FEEDBACK_MAX_INPUT_BYTES', 262145],
    ['AI_FEEDBACK_MAX_OUTPUT_TOKENS', 255],
    ['AI_FEEDBACK_MAX_OUTPUT_TOKENS', 4097],
    ['AI_FEEDBACK_MAX_INPUT_BYTES', 20000.5],
    ['AI_FEEDBACK_MAX_OUTPUT_TOKENS', 'invalid'],
  ])('rejects %s=%p', (key, value) => {
    expect(validate({ [key]: value }).error).toBeDefined();
  });
});

describe('AI request body dump env validation (no I/O)', () => {
  it('defaults to disabled independently of the debug flag', () => {
    for (const debugEnabled of ['true', 'false']) {
      const result = validate({ AI_FEEDBACK_DEBUG_ENABLED: debugEnabled });
      expect(result.error).toBeUndefined();
      expect(result.value.AI_FEEDBACK_DUMP_REQUEST_BODY).toBe(false);
    }
  });

  it.each([
    ['true', true],
    ['false', false],
    [true, true],
    [false, false],
  ])('normalizes %p to boolean %p', (input, expected) => {
    const result = validate({ AI_FEEDBACK_DUMP_REQUEST_BODY: input });
    expect(result.error).toBeUndefined();
    expect(result.value.AI_FEEDBACK_DUMP_REQUEST_BODY).toBe(expected);
  });

  it.each(['yes', 'no', '1', '0', '', 1, 0, null])(
    'rejects invalid dump boolean %p',
    (input) => {
      const result = validate({ AI_FEEDBACK_DUMP_REQUEST_BODY: input });
      expect(result.error?.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ['AI_FEEDBACK_DUMP_REQUEST_BODY'] }),
        ]),
      );
    },
  );
});
