import { describe, expect, it } from 'vitest';
import { validateExtensionEnv } from '../src/config/validateExtensionEnv.ts';

describe('validateExtensionEnv', () => {
  it('rejeita CHROME_EXTENSION_ID curto ou fora do padrão [a-p]{32}', () => {
    expect(() =>
      validateExtensionEnv({
        CHROME_EXTENSION_ID: 'curto',
        ALLOW_EXTENSION_ORIGIN: 'false',
      }),
    ).toThrow('invalid_chrome_extension_id_format:curto');

    expect(() =>
      validateExtensionEnv({
        CHROME_EXTENSION_ID: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
        ALLOW_EXTENSION_ORIGIN: 'false',
      }),
    ).toThrow('invalid_chrome_extension_id_format:zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz');
  });

  it('exige CHROME_EXTENSION_ID em produção quando ALLOW_EXTENSION_ORIGIN=true', () => {
    expect(() =>
      validateExtensionEnv({
        NODE_ENV: 'production',
        ALLOW_EXTENSION_ORIGIN: 'true',
      }),
    ).toThrow('missing_chrome_extension_id_in_production');
  });

  it('normaliza e aceita lista separada por vírgula de IDs válidos', () => {
    const res = validateExtensionEnv({
      NODE_ENV: 'production',
      ALLOW_EXTENSION_ORIGIN: 'true',
      CHROME_EXTENSION_ID:
        'ABCDEFABCDEFABCDEFABCDEFABCDEFAB, ponmlkjihgfedcbaponmlkjihgfedcba',
    });
    expect(res).toEqual({
      allowExtensionOrigin: true,
      chromeExtensionIds: [
        'abcdefabcdefabcdefabcdefabcdefab',
        'ponmlkjihgfedcbaponmlkjihgfedcba',
      ],
    });
  });

  it('aceita ID canônico de 32 caracteres no alfabeto a-p', () => {
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    const res = validateExtensionEnv({
      NODE_ENV: 'production',
      ALLOW_EXTENSION_ORIGIN: 'true',
      CHROME_EXTENSION_ID: id,
    });
    expect(res).toEqual({
      allowExtensionOrigin: true,
      chromeExtensionIds: [id],
    });
  });

  it('rejeita ID fora do formato canônico em staging', () => {
    expect(() =>
      validateExtensionEnv({
        NODE_ENV: 'staging',
        ALLOW_EXTENSION_ORIGIN: 'true',
        CHROME_EXTENSION_ID: 'xyz-invalido',
      }),
    ).toThrow('invalid_chrome_extension_id_format:xyz-invalido');
  });

  it('permite fallback local em desenvolvimento sem CHROME_EXTENSION_ID', () => {
    const res = validateExtensionEnv({
      NODE_ENV: 'development',
      ALLOW_EXTENSION_ORIGIN: 'true',
    });
    expect(res).toEqual({
      allowExtensionOrigin: true,
      chromeExtensionIds: [],
    });
  });
});

describe('validateExtensionEnv - múltiplos IDs', () => {
  it('normaliza para minúsculas, remove espaços e aceita lista separada por vírgula', () => {
    const first = 'ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP';
    const second = 'PONMLKJIHGFEDCBAPONMLKJIHGFEDCBA';

    const res = validateExtensionEnv({
      NODE_ENV: 'production',
      ALLOW_EXTENSION_ORIGIN: 'true',
      CHROME_EXTENSION_ID: `  ${first} ,  ${second}  `,
    });

    expect(res).toEqual({
      allowExtensionOrigin: true,
      chromeExtensionIds: [first.toLowerCase(), second.toLowerCase()],
    });
  });

  it('falha se apenas um dos IDs da lista for inválido', () => {
    const validId = 'abcdefghijklmnopabcdefghijklmnop';

    expect(() =>
      validateExtensionEnv({
        NODE_ENV: 'staging',
        ALLOW_EXTENSION_ORIGIN: 'true',
        CHROME_EXTENSION_ID: `${validId}, id-invalido`,
      }),
    ).toThrow('invalid_chrome_extension_id_format:id-invalido');
  });
});
