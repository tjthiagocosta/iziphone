'use client';

import type { CallSettings } from '@repo/dto';
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/components/providers/AuthProvider';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { getCallSettings, updateCallSettings } from '@/lib/api/user';

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** The signed-in user's own call settings. */
export default function CallSettingsPage() {
  const { user, isLoading: authLoading } = useAuth();
  const [settings, setSettings] = useState<CallSettings | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSettings = useCallback(async () => {
    try {
      setError(null);
      setSettings(await getCallSettings());
    } catch (loadError) {
      setError(messageOf(loadError, 'Failed to load your call settings'));
    }
  }, []);

  useEffect(() => {
    if (user) {
      void loadSettings();
    }
  }, [user, loadSettings]);

  const handleCallWaiting = async (callWaiting: boolean) => {
    try {
      setIsSaving(true);
      setError(null);
      setSettings(await updateCallSettings({ callWaiting }));
    } catch (saveError) {
      setError(messageOf(saveError, 'Failed to save your call settings'));
    } finally {
      setIsSaving(false);
    }
  };

  if (authLoading || (user && !settings && !error)) {
    return <p className="text-muted-foreground">Loading...</p>;
  }

  if (!user) {
    return (
      <p className="text-muted-foreground">
        Please sign in to view your call settings.
      </p>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Calls</CardTitle>
        <CardDescription>How calls reach you.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && (
          <div
            role="alert"
            className="p-3 text-sm text-red-600 bg-red-50 rounded-md dark:bg-red-900/20 dark:text-red-400"
          >
            {error}
          </div>
        )}

        {settings && (
          <div className="flex items-center justify-between gap-4 p-3 rounded-md border">
            <div>
              <Label htmlFor="call-waiting">Call waiting</Label>
              <p
                id="call-waiting-description"
                className="text-sm text-muted-foreground"
              >
                Let calls to your own number ring while you are on a call.
              </p>
            </div>
            <Switch
              id="call-waiting"
              aria-describedby="call-waiting-description"
              checked={settings.callWaiting}
              onCheckedChange={(checked) => void handleCallWaiting(checked)}
              disabled={isSaving}
            />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
