'use client';

import { useState, useEffect } from 'react';
import { useTranslations, useLocale } from 'next-intl';
import { authApi } from '@/lib/api-client';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Card, CardContent } from '@/components/ui/Card';
import { LocaleSwitcher } from '@/components/LocaleSwitcher';
import Link from 'next/link';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { createForgotPasswordSchema, type ForgotPasswordFormData } from '@/lib/validation';

export default function ForgotPasswordPage() {
  const t = useTranslations('ForgotPassword');
  const tCommon = useTranslations('Common');
  const tLogin = useTranslations('Login');
  const tValidation = useTranslations('Validation');
  const locale = useLocale() as 'de' | 'en';
  const [submitted, setSubmitted] = useState(false);
  const [apiError, setApiError] = useState('');
  const [mounted, setMounted] = useState(false);

  // Prevent native form submission before client hydration attaches the
  // React onSubmit handler (same guard as login/register).
  useEffect(() => {
    setMounted(true);
  }, []);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ForgotPasswordFormData>({
    resolver: zodResolver(createForgotPasswordSchema(tValidation)),
    // Validation feedback only after the first submit attempt; afterwards
    // fields re-validate as the user types (react-hook-form default).
    mode: 'onSubmit',
  });

  const onSubmit = async (data: ForgotPasswordFormData) => {
    setApiError('');
    try {
      await authApi.forgotPassword(data.email, locale);
      // The backend answers uniformly (no account-existence hint) — the
      // success text is always the same, never branched on the response.
      setSubmitted(true);
    } catch (err: unknown) {
      setApiError(authApi.getErrorMessage(err));
    }
  };

  return (
    <div className="min-h-screen gradient-bg flex items-center justify-center p-6">
      <div className="w-full max-w-md animate-fade-in">
        {/* Logo */}
        <div className="text-center mb-12">
          <h1 className="font-serif text-4xl font-bold mb-3 text-primary">
            Doclos
          </h1>
          <p className="text-muted-foreground leading-relaxed">
            {tCommon('brandTagline')}
          </p>
        </div>

        {/* Forgot Password Card */}
        <Card>
          <CardContent className="p-8">
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-serif text-2xl font-semibold">
                {t('title')}
              </h2>
              <LocaleSwitcher />
            </div>
            <p className="text-sm text-muted-foreground mb-8">
              {t('subtitle')}
            </p>

            <form onSubmit={handleSubmit(onSubmit)} className="space-y-5">
              {/* Email */}
              <div>
                <label className="block text-sm font-medium mb-2.5 text-foreground" htmlFor="email">
                  {t('emailLabel')}
                </label>
                <Input
                  id="email"
                  type="email"
                  placeholder={tLogin('emailPlaceholder')}
                  {...register('email')}
                  error={errors.email?.message}
                  autoComplete="email"
                  disabled={submitted}
                  className="py-3"
                />
              </div>

              {/* Success Message — the backend answer is uniform, so this text
                  is shown regardless of the response content */}
              {submitted && (
                <div className="p-4 rounded-xl bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-900">
                  <p className="text-sm text-green-700 dark:text-green-400">{t('success')}</p>
                </div>
              )}

              {/* API Error */}
              {apiError && !submitted && (
                <div className="p-4 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-900">
                  <p className="text-sm text-red-700 dark:text-red-400">{apiError}</p>
                </div>
              )}

              <Button
                type="submit"
                className="w-full py-3"
                disabled={!mounted || submitted}
                isLoading={isSubmitting}
              >
                {t('submit')}
              </Button>
            </form>

            {submitted && (
              <div className="mt-8 text-center">
                <Link href="/login" className="text-primary hover:underline font-medium text-sm">
                  {t('backToLogin')}
                </Link>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Footer */}
        <p className="text-center text-xs text-muted-foreground mt-10">
          {tCommon('footer')}
        </p>
      </div>
    </div>
  );
}
