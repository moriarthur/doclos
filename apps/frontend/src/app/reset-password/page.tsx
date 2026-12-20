'use client';

import { useState, useEffect, Suspense } from 'react';
import { useTranslations } from 'next-intl';
import { authApi } from '@/lib/api-client';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Card, CardContent } from '@/components/ui/Card';
import { LocaleSwitcher } from '@/components/LocaleSwitcher';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { createResetPasswordSchema, type ResetPasswordFormData } from '@/lib/validation';
import { Loader2, Eye, EyeOff } from 'lucide-react';

// Force dynamic rendering for this page since it uses useSearchParams
export const dynamic = 'force-dynamic';

function ResetPasswordForm() {
  const router = useRouter();
  const t = useTranslations('ResetPassword');
  const tCommon = useTranslations('Common');
  const tLogin = useTranslations('Login');
  const tValidation = useTranslations('Validation');
  const searchParams = useSearchParams();
  const token = searchParams.get('token');
  const [invalidToken, setInvalidToken] = useState(false);
  const [success, setSuccess] = useState(false);
  const [apiError, setApiError] = useState('');
  const [showPassword, setShowPassword] = useState(false);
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
    watch,
  } = useForm<ResetPasswordFormData>({
    resolver: zodResolver(createResetPasswordSchema(tValidation)),
    // Validation feedback only after the first submit attempt; afterwards
    // fields re-validate as the user types (react-hook-form default).
    mode: 'onSubmit',
  });

  const password = watch('password');

  const onSubmit = async (data: ResetPasswordFormData) => {
    setApiError('');
    if (!token) return;
    try {
      await authApi.resetPassword(token, data.password);
      // Success → brief confirmation, then on to the login form.
      setSuccess(true);
      setTimeout(() => {
        router.push('/login');
      }, 2000);
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 401) {
        // Unknown / expired / already-used token
        setInvalidToken(true);
      } else {
        setApiError(authApi.getErrorMessage(err));
      }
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

        {/* Reset Password Card */}
        <Card>
          <CardContent className="p-8">
            <div className="flex items-center justify-between mb-8">
              <h2 className="font-serif text-2xl font-semibold">
                {t('title')}
              </h2>
              <LocaleSwitcher />
            </div>

            {/* Missing token or rejected token (401) */}
            {(!token || invalidToken) && (
              <div className="space-y-6">
                <div className="p-4 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-900">
                  <p className="text-sm text-red-700 dark:text-red-400">{t('invalidToken')}</p>
                </div>
                <div className="text-center">
                  <Link
                    href="/forgot-password"
                    className="text-primary hover:underline font-medium text-sm"
                  >
                    {t('goToForgot')}
                  </Link>
                </div>
              </div>
            )}

            {/* Token present — password form */}
            {token && !invalidToken && (
              <form onSubmit={handleSubmit(onSubmit)} className="space-y-5">
                {/* New Password */}
                <div>
                  <label className="block text-sm font-medium mb-2.5 text-foreground" htmlFor="password">
                    {t('passwordLabel')}
                  </label>
                  <div className="relative">
                    <Input
                      id="password"
                      type={showPassword ? 'text' : 'password'}
                      placeholder={tLogin('passwordPlaceholder')}
                      {...register('password')}
                      error={errors.password?.message}
                      autoComplete="new-password"
                      disabled={success}
                      className="py-3 pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-3 top-5 -translate-y-1/2 text-border hover:text-foreground transition-colors"
                      tabIndex={-1}
                      aria-label={showPassword ? tLogin('hidePassword') : tLogin('showPassword')}
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                  {password && password.length >= 1 && password.length < 12 && !errors.password && (
                    <p className="mt-1.5 text-xs text-muted-foreground">
                      {tLogin('passwordMin')}
                    </p>
                  )}
                </div>

                {/* Success Message */}
                {success && (
                  <div className="p-4 rounded-xl bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-900">
                    <p className="text-sm text-green-700 dark:text-green-400">{t('success')}</p>
                  </div>
                )}

                {/* API Error */}
                {apiError && !success && (
                  <div className="p-4 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-900">
                    <p className="text-sm text-red-700 dark:text-red-400">{apiError}</p>
                  </div>
                )}

                <Button
                  type="submit"
                  className="w-full py-3"
                  disabled={!mounted || success}
                  isLoading={isSubmitting}
                >
                  {t('submit')}
                </Button>
              </form>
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

// Wrap in Suspense to handle useSearchParams (Next 15 requirement)
export default function ResetPasswordPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen gradient-bg flex items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    }>
      <ResetPasswordForm />
    </Suspense>
  );
}
