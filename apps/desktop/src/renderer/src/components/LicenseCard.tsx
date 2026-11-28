import { useEffect, useState, type ReactNode } from 'react';
import { Badge, Button, Card, Group, Modal, Stack, Text, Textarea, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import type { LicenseState, LicenseStatus } from '@bm/shared';
import { fmtDate } from '../lib/format';
import { t, tx } from '../i18n';
import { LicenseAdminCard } from './LicenseAdminCard';

/** License state from main, kept in sync by push events (D79); undefined while loading, null without a license manager. */
export function useLicenseState(): LicenseState | null | undefined {
  const [s, setS] = useState<LicenseState | null | undefined>(undefined);
  useEffect(() => {
    void window.bm.desktop.license.get().then(setS);
    return window.bm.desktop.license.onState(setS);
  }, []);
  return s;
}

export const statusColor = (s: LicenseStatus): string => (s === 'valid' ? 'teal' : s === 'missing' ? 'gray' : 'red');
const bold = { b: (x: ReactNode) => <b>{x}</b> };

/** Why the key does not work and what to do, by status. */
export function licenseWhy(s: LicenseState): ReactNode {
  const who = { name: s.holder?.name ?? '', email: s.holder?.email ?? '' };
  switch (s.status) {
    case 'missing':
      return t('lic.why.missing');
    case 'invalid':
      return t('lic.why.invalid');
    case 'revoked':
      return t('lic.why.revoked', who);
    case 'expired':
      return t('lic.why.expired', who);
    case 'unverified':
      return tx('lic.why.unverified', { days: s.graceDays }, bold);
    default:
      return null;
  }
}

export async function checkLicense(): Promise<void> {
  const s = await window.bm.desktop.license.check();
  if (s?.listError) notifications.show({ color: 'orange', message: t('lic.lastError', { error: s.listError }), autoClose: 10000 });
}

/** Key input with «Activate»; the error says what to do with the key. */
export function KeyForm({ onDone }: { onDone?: () => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Stack gap="xs">
      <Textarea
        value={text}
        onChange={(e) => {
          setText(e.currentTarget.value);
          setError(null);
        }}
        placeholder={t('lic.placeholder')}
        autosize
        minRows={3}
        maxRows={6}
        styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)', fontSize: 12, wordBreak: 'break-all' } }}
        error={error}
        data-testid="license-key"
      />
      <Group>
        <Button
          loading={busy}
          disabled={!text.trim()}
          data-testid="license-activate"
          onClick={async () => {
            setBusy(true);
            const r = await window.bm.desktop.license.activate(text);
            setBusy(false);
            if (!r.ok) return setError(t(`lic.reason.${r.reason}`));
            setText('');
            notifications.show({ color: 'teal', message: t('lic.activated', { name: r.state.holder?.name ?? '' }) });
            onDone?.();
          }}
        >
          {t('lic.activate')}
        </Button>
      </Group>
    </Stack>
  );
}

/** Settings → Приложение: who the key is issued to, the last list check, «Check now», «Replace the key». */
export function LicenseCard() {
  const s = useLicenseState();
  const [replace, setReplace] = useState(false);
  if (!s) return null;
  const h = s.holder;
  return (
    <>
      <Card withBorder data-testid="license-card">
        <Stack gap="xs">
          <Group justify="space-between">
            <Title order={5}>{t('lic.title')}</Title>
            <Badge variant="light" color={statusColor(s.status)}>
              {t(`lic.status.${s.status}`)}
            </Badge>
          </Group>
          {!s.enforced && (
            <Text size="sm" c="dimmed">
              {t('lic.card.notEnforced')}
            </Text>
          )}
          {h && (
            <Text size="sm">
              {tx('lic.card.holder', { name: h.name, email: h.email }, bold)}
              <br />
              {t('lic.card.number', { id: h.id, kind: t(`lic.card.kind.${h.kind}`), date: fmtDate(h.issuedAt) })}
              {h.expiresAt ? ` ${t('lic.card.until', { date: fmtDate(h.expiresAt) })}` : ''}
            </Text>
          )}
          {s.status !== 'valid' && s.status !== 'missing' && <Text size="sm">{licenseWhy(s)}</Text>}
          {h && (
            <Text size="xs" c="dimmed">
              {s.listOkAt ? t('lic.card.lastList', { date: fmtDate(s.listOkAt) }) : t('lic.card.neverList')}
              {s.listError ? ` ${t('lic.lastError', { error: s.listError })}` : ''}
            </Text>
          )}
          <Group>
            <Button variant="default" loading={s.checking} disabled={!h} onClick={() => void checkLicense()}>
              {t('lic.checkNow')}
            </Button>
            <Button variant="subtle" onClick={() => setReplace(true)}>
              {t('lic.replace')}
            </Button>
          </Group>
        </Stack>
      </Card>
      {s.admin && <LicenseAdminCard />}
      <Modal opened={replace} onClose={() => setReplace(false)} title={t('lic.card.replaceTitle')} size="lg">
        <KeyForm onDone={() => setReplace(false)} />
      </Modal>
    </>
  );
}
