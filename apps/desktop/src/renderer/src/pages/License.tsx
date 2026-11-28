import type { ReactNode } from 'react';
import { Badge, Button, Card, Center, Group, Stack, Text, Title } from '@mantine/core';
import type { LicenseState } from '@bm/shared';
import { checkLicense, KeyForm, licenseWhy, statusColor, useLicenseState } from '../components/LicenseCard';
import { UpdatesCard } from '../components/UpdatesCard';
import { t } from '../i18n';

/** Shows the activation screen instead of the app while an enforced license is not valid (Core is not running then). */
export function LicenseGate({ children }: { children: ReactNode }) {
  const s = useLicenseState();
  if (s === undefined) return null;
  if (s && s.enforced && s.status !== 'valid') return <LicenseScreen state={s} />;
  return <>{children}</>;
}

/** Activation screen (D79): shown instead of the app while the key is missing, revoked, expired or not verified. */
export function LicenseScreen({ state: s }: { state: LicenseState }) {
  return (
    <Center mih="100vh" p="xl">
      <Stack w="100%" maw={640} data-testid="license-screen">
        <Card withBorder p="xl">
          <Stack>
            <Group justify="space-between">
              <Title order={3}>{t('lic.title')}</Title>
              <Badge variant="light" color={statusColor(s.status)}>
                {t(`lic.status.${s.status}`)}
              </Badge>
            </Group>
            {s.status !== 'missing' && <Text size="sm">{licenseWhy(s)}</Text>}
            {s.status === 'unverified' && s.listError && (
              <Text size="xs" c="dimmed">
                {t('lic.lastError', { error: s.listError })}
              </Text>
            )}
            <Text size="sm">{t('lic.intro')}</Text>
            <KeyForm />
            <Group>
              {s.holder && (
                <Button variant="default" loading={s.checking} onClick={() => void checkLicense()}>
                  {t('lic.checkNow')}
                </Button>
              )}
              <Button variant="subtle" color="gray" onClick={() => void window.bm.desktop.quit()}>
                {t('lic.quit')}
              </Button>
            </Group>
            <Text size="xs" c="dimmed">
              {t('lic.untouched')}
            </Text>
          </Stack>
        </Card>
        <UpdatesCard />
      </Stack>
    </Center>
  );
}
