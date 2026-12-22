export interface AuthHealthSettings {
  disable_signup?: boolean;
  mailer_autoconfirm?: boolean;
  external?: { email?: boolean };
}

/** 같은 사이트의 홈으로 대체된 링크도 복구 화면을 열지 못하므로 실패다. */
export function matchesRecoveryCallback(link: string, appUrl: string): boolean {
  try {
    const targets = new URL(link).searchParams.getAll('redirect_to');
    if (targets.length !== 1) return false;
    const target = new URL(targets[0]);
    return target.origin === new URL(appUrl).origin && !target.username && !target.password
      && target.pathname === '/auth/callback' && !target.hash
      && target.searchParams.size === 1 && target.searchParams.get('next') === '/reset-password';
  } catch {
    return false;
  }
}

/** 운영 선언과 실제 Auth 설정을 대조한다. SMTP 선언은 수신 성공 증거가 아니다. */
export function authConfigurationProblems(
  settings: AuthHealthSettings,
  config: { signupMode?: string; smtpDeclared: boolean },
): string[] {
  const problems: string[] = [];
  if (config.signupMode === 'invite' && settings.disable_signup !== true) {
    problems.push('초대 전용이라고 선언했지만 Auth 공개 가입이 닫혀 있지 않습니다. 운영 모드와 실제 가입 설정을 일치시켜주세요.');
  }
  if (config.signupMode === 'public' && settings.disable_signup !== false) {
    problems.push('공개 가입 모드인데 실제 공개 가입 허용 상태를 확인하지 못했습니다. 가입 설정을 확인해주세요.');
  }
  if (settings.external?.email === false) {
    problems.push('이메일 인증이 꺼져 있습니다. 이메일 로그인과 복구 경로를 확인해주세요.');
  }
  // 가입 확인을 끄거나 초대만 받아도 비밀번호 복구는 메일에 의존한다.
  if (!config.smtpDeclared) {
    problems.push('운영 SMTP 준비가 확인되지 않았습니다. 가입 모드와 별개로 비밀번호 복구 메일을 실제로 수신할 수 있어야 합니다. 관리자 SMTP·발송 제한을 확인하고 가입/복구 수신 검증 후 준비 상태를 등록해주세요.');
  }
  return problems;
}
