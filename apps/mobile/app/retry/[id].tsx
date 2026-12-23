import { useLocalSearchParams, useRouter } from 'expo-router';
import React from 'react';
import { useApp } from '../../src/application/app-context';
import { EmptyState, LoadingBlock, Screen } from '../../src/ui/primitives';
import { RetryInputEditor } from '../../src/ui/retry-input-editor';

export default function RetryInputScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { service, refresh } = useApp();
  const router = useRouter();
  const raw = service?.getRawInput(id);

  if (!service)
    return (
      <Screen>
        <LoadingBlock />
      </Screen>
    );
  if (!raw || raw.deletedAt || raw.lifecycleStatus !== 'parse_failed') {
    return (
      <Screen>
        <EmptyState title="这条输入已不在失败状态" />
      </Screen>
    );
  }

  const returnToLedger = () => {
    router.back();
    void refresh();
  };

  return (
    <Screen>
      <RetryInputEditor
        key={raw.id}
        initialText={raw.revisedText ?? raw.rawText}
        failureReason={raw.parseErrorMessage}
        onSave={(text) => {
          service.reviseAndRetryParse(raw.id, text);
          returnToLedger();
        }}
        onDelete={() => {
          service.softDeleteFailedRawInput(raw.id);
          returnToLedger();
        }}
      />
    </Screen>
  );
}
