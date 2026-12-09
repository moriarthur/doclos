import { z } from 'zod';

// A translation function for a Validation namespace key.
type T = (key: string) => string;

// Login schema — messages resolved via i18n at form-init time.
export function createLoginSchema(t: T) {
  return z.object({
    email: z
      .string()
      .min(1, t('emailRequired'))
      .email(t('emailInvalid')),
    password: z
      .string()
      .min(1, t('passwordRequired'))
      .min(12, t('passwordMin')),
  });
}

export type LoginFormData = z.infer<ReturnType<typeof createLoginSchema>>;

// Registration schema
export function createRegisterSchema(t: T) {
  const passwordSchema = z.string().min(12, t('passwordMin'));

  return z
    .object({
      name: z
        .string()
        .min(1, t('nameRequired'))
        .min(2, t('nameMin'))
        .max(100, t('nameMax'))
        .trim(),
      email: z
        .string()
        .min(1, t('emailRequired'))
        .email(t('emailInvalid'))
        .trim()
        .toLowerCase(),
      password: passwordSchema,
      confirmPassword: z.string().min(1, t('confirmRequired')),
    })
    .refine((data) => data.password === data.confirmPassword, {
      message: t('passwordMismatch'),
      path: ['confirmPassword'],
    });
}

export type RegisterFormData = z.infer<ReturnType<typeof createRegisterSchema>>;

// Forgot-password schema (email only)
export function createForgotPasswordSchema(t: T) {
  return z.object({
    email: z
      .string()
      .min(1, t('emailRequired'))
      .email(t('emailInvalid'))
      .trim()
      .toLowerCase(),
  });
}

export type ForgotPasswordFormData = z.infer<ReturnType<typeof createForgotPasswordSchema>>;

// Reset-password schema (new password, same minimum as registration)
export function createResetPasswordSchema(t: T) {
  return z.object({
    password: z.string().min(12, t('passwordMin')),
  });
}

export type ResetPasswordFormData = z.infer<ReturnType<typeof createResetPasswordSchema>>;
