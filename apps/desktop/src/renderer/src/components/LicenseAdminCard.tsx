import { useCallback, useEffect, useState } from 'react';
import { ActionIcon, Alert, Badge, Button, Card, Code, Group, SegmentedControl, Stack, Table, Text, TextInput, Title, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconCopy } from '@tabler/icons-react';
import type { LicenseAdminOverview, LicenseAdminResult, LicenseIssued } from '@bm/shared';
import { fmtDate } from '../lib/format';
import { t } from '../i18n';

/** Shows a failed author action in the interface language; returns the result or null. */
function take<T>(r: LicenseAdminResult<T>): T | null {
  if (r.ok) return r.result;
  notifications.show({ color: 'red', title: t('lic.admin.title'), message: t(`lic.admin.err.${r.code}`, { message: r.message }), autoClose: 15000 });
  return null;
}

async function copy(text: string): Promise<void> {
  await window.bm.desktop.copy(text);
  notifications.show({ message: t('common.copied') });
}

/** Settings → Приложение → «Ліцензії (автор)» (D79): issue keys, revoke them, publish the revocation list. */
export function LicenseAdminCard() {
  const admin = window.bm.desktop.license.admin;
  const [o, setO] = useState<LicenseAdminOverview | null>(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [kind, setKind] = useState<'user' | 'developer'>('user');
  const [expires, setExpires] = useState('');
  const [issued, setIssued] = useState<LicenseIssued | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const r = take(await admin.overview());
    if (r) setO(r);
  }, [admin]);
  useEffect(() => void reload(), [reload]);

  const run = async <T,>(what: string, fn: () => Promise<LicenseAdminResult<T>>): Promise<T | null> => {
    setBusy(what);
    try {
      return take(await fn());
    } finally {
      setBusy(null);
      await reload();
    }
  };

  const issue = async () => {
    const e = await run('issue', () => admin.issue({ name, email, kind, expiresAt: expires || null }));
    if (!e) return;
    setIssued(e);
    setName('');
    setEmail('');
    setExpires('');
  };

  const revoke = async (e: LicenseIssued) => {
    const answer = await window.bm.desktop.confirm({
      message: t('lic.admin.revokeConfirm', { id: e.id, name: e.name }),
      detail: t('lic.admin.revokeDetail'),
      buttons: [t('lic.admin.revoke'), t('common.cancel')],
    });
    if (answer !== 0) return;
    if ((await run('revoke', () => admin.revoke(e.id))) !== null) notifications.show({ color: 'orange', message: t('lic.admin.revoked', { id: e.id }) });
  };

  const chooseRepo = async () => {
    const dir = await window.bm.desktop.selectDirectory(t('lic.admin.repo'));
    if (dir) await run('repo', () => admin.setRepoDir(dir));
  };

  const publish = async () => {
    const answer = await window.bm.desktop.confirm({
      message: t('lic.admin.publishConfirm'),
      detail: t('lic.admin.publishDetail', { dir: o?.repoDir ?? '' }),
      buttons: [t('lic.admin.publish'), t('common.cancel')],
    });
    if (answer !== 0) return;
    if ((await run('publish', () => admin.publish())) !== null) notifications.show({ color: 'teal', message: t('lic.admin.published') });
  };

  return (
    <Card withBorder data-testid="license-admin">
      <Stack gap="sm">
        <Title order={5}>{t('lic.admin.title')}</Title>
        <Text size="xs" c="dimmed">
          {t('lic.admin.intro')}
        </Text>

        <Text fw={600} size="sm">
          {t('lic.admin.issue')}
        </Text>
        <Group align="flex-end" wrap="wrap">
          <TextInput label={t('lic.admin.name')} value={name} onChange={(e) => setName(e.currentTarget.value)} w={220} data-testid="lic-admin-name" />
          <TextInput label={t('lic.admin.email')} value={email} onChange={(e) => setEmail(e.currentTarget.value)} w={240} data-testid="lic-admin-email" />
          <Stack gap={4}>
            <Text size="sm" fw={500}>
              {t('lic.admin.kind')}
            </Text>
            <SegmentedControl
              value={kind}
              onChange={(v) => setKind(v === 'developer' ? 'developer' : 'user')}
              data={[
                { value: 'user', label: t('lic.card.kind.user') },
                { value: 'developer', label: t('lic.card.kind.developer') },
              ]}
            />
          </Stack>
          <TextInput type="date" label={t('lic.admin.expires')} value={expires} onChange={(e) => setExpires(e.currentTarget.value)} w={170} />
          <Button loading={busy === 'issue'} disabled={!name.trim() || !email.trim()} onClick={() => void issue()} data-testid="lic-admin-issue">
            {t('lic.admin.issue')}
          </Button>
        </Group>
        <Text size="xs" c="dimmed">
          {t('lic.admin.formHint')}
        </Text>
        {issued && (
          <Alert color="teal" withCloseButton onClose={() => setIssued(null)}>
            <Stack gap={6}>
              <Text size="sm">{t('lic.admin.issued', { name: issued.name })}</Text>
              <Group wrap="nowrap" align="flex-start">
                <Code block style={{ wordBreak: 'break-all', whiteSpace: 'pre-wrap', flex: 1 }} data-testid="lic-admin-key">
                  {issued.key}
                </Code>
                <Button size="xs" leftSection={<IconCopy size={14} />} onClick={() => void copy(issued.key)}>
                  {t('common.copy')}
                </Button>
              </Group>
            </Stack>
          </Alert>
        )}

        <Group align="flex-end">
          <TextInput label={t('lic.admin.repo')} description={t('lic.admin.repoHint')} value={o?.repoDir ?? ''} readOnly style={{ flex: 1 }} />
          <Button variant="default" loading={busy === 'repo'} onClick={() => void chooseRepo()}>
            {t('lic.admin.chooseRepo')}
          </Button>
        </Group>
        {o?.unpublished && (
          <Alert color="orange">
            <Group justify="space-between">
              <Text size="sm">{t('lic.admin.unpublished')}</Text>
              <Button size="xs" color="orange" loading={busy === 'publish'} onClick={() => void publish()}>
                {t('lic.admin.publish')}
              </Button>
            </Group>
          </Alert>
        )}

        <Text fw={600} size="sm">
          {t('lic.admin.list')}
        </Text>
        {!o?.issued.length ? (
          <Text size="sm" c="dimmed">
            {t('lic.admin.none')}
          </Text>
        ) : (
          <Table striped withTableBorder fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('lic.admin.col.number')}</Table.Th>
                <Table.Th>{t('lic.admin.col.who')}</Table.Th>
                <Table.Th>{t('lic.admin.kind')}</Table.Th>
                <Table.Th>{t('lic.admin.col.date')}</Table.Th>
                <Table.Th>{t('lic.admin.col.state')}</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {o.issued.map((e) => (
                <Table.Tr key={e.id}>
                  <Table.Td>{e.id}</Table.Td>
                  <Table.Td>
                    {e.name}
                    <Text size="xs" c="dimmed">
                      {e.email}
                    </Text>
                  </Table.Td>
                  <Table.Td>{t(`lic.card.kind.${e.kind}`)}</Table.Td>
                  <Table.Td>{fmtDate(e.issuedAt)}</Table.Td>
                  <Table.Td>
                    {e.revokedAt ? (
                      <Badge variant="light" color="red">
                        {t('lic.admin.revokedAt', { date: fmtDate(e.revokedAt) })}
                      </Badge>
                    ) : (
                      <Badge variant="light" color="teal">
                        {e.expiresAt ? t('lic.card.until', { date: fmtDate(e.expiresAt) }) : t('lic.admin.active')}
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <Tooltip label={t('lic.admin.copyKey')}>
                        <ActionIcon variant="subtle" onClick={() => void copy(e.key)}>
                          <IconCopy size={16} />
                        </ActionIcon>
                      </Tooltip>
                      {!e.revokedAt && (
                        <Button size="compact-xs" variant="subtle" color="red" loading={busy === 'revoke'} onClick={() => void revoke(e)}>
                          {t('lic.admin.revoke')}
                        </Button>
                      )}
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Stack>
    </Card>
  );
}
