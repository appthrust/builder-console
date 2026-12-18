import type { BuildDraft, DraftCapabilities } from '../../model/contracts/build'
import { localized } from '../../shell/language'

const ja = {
  checkFailed: 'AI 開発の権限を確認できません。もう一度お試しください。',
  cannotCreate: 'AI でアプリを作るには、プロジェクトのアプリ作成権限が必要です。',
  platform: 'このアプリの開発権限がありません。プロジェクトの管理者にご相談ください。',
  console: 'AI で直すには、このアプリの担当者への登録が必要です。',
  proposal: 'このアプリへの提案には、プロジェクトの開発権限が必要です。',
  unpublished: '未公開',
  privateBuild: 'アプリは未公開です。プレビューで確認できます。追加の変更は「AIで直す」から提案してください。',
  privatePlan: 'このアプリは公開せずに作成します。',
  denied: '権限を確認できないため、相談の内容を表示できません。',
  stop: 'この実行を停止する',
  stopped: '停止を受け付けました。',
  stopFailed: '停止を確認できませんでした。',
  hold: {
    CreatorGrantPending: '作成したアプリの開発権限が反映されるのを待っています。',
    SourceIdentityPending: 'アプリの作成元を確認しています。確認が終わるまで開発を開始できません。',
    DatabaseMigrationPending: 'データベースの変更手続きが必要です。管理者にご相談ください。手続きが終わるまで変更は公開されません。',
  } satisfies Record<NonNullable<BuildDraft['holdReason']>, string>,
}
const en: typeof ja = {
  checkFailed: 'Could not check access to AI development. Please try again.',
  cannotCreate: 'Creating an app with AI requires permission to create apps in this project.',
  platform: 'You need development access to this app. Contact a project administrator.',
  console: 'Ask to be added as a maintainer of this app to improve it with AI.',
  proposal: 'Proposing changes to this app requires development access to the project.',
  unpublished: 'Unpublished',
  privateBuild: 'The app is unpublished. Check the preview, then use Improve with AI to propose further changes.',
  privatePlan: 'This app will be created without publishing it.',
  denied: 'We could not verify your access. The conversation is hidden.',
  stop: 'Stop this run',
  stopped: 'Stop request accepted.',
  stopFailed: 'Could not confirm the stop request.',
  hold: {
    CreatorGrantPending: 'Waiting for development access to the new app.',
    SourceIdentityPending: 'Development will start once the source of this app is confirmed.',
    DatabaseMigrationPending: 'Contact a database administrator. The changes cannot go live until the database update is complete.',
  },
}
export const aiText = localized({ ja, en })

/** A hint for a Console maintainer. The server chooses and rechecks the route, including for existing drafts. */
export function canImprove(capabilities: DraftCapabilities | undefined) {
  return !!capabilities && (capabilities.canImprove || capabilities.canProposeLegacy)
}
