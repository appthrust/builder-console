import type { BuildDraft, DraftCapabilities } from '../../model/contracts/build'
import { localized } from '../../shell/language'

const ja = {
  checkFailed: 'AI 開発の権限を確認できません。もう一度お試しください。',
  cannotCreate: 'AI でアプリを作るには、プロジェクトのアプリ作成権限が必要です。',
  environment: 'このプロジェクトでは、作成者向けの AI 開発環境がまだ利用できません。管理者に環境の確認を依頼してください。',
  policy: 'プロジェクトの承認ルールにより、AI での新規作成は利用できません。',
  unavailable: '現在、AI での新規作成は利用できません。管理者に利用条件の確認を依頼してください。',
  platform: 'このアプリでは「AIで直す」を利用できません。プロジェクトの管理者にご相談ください。',
  proposal: 'このアプリへの提案には、プロジェクトの開発権限が必要です。',
  unpublished: '未公開',
  signedInOnly: 'サインインで利用可',
  privateBuild: 'アプリは未公開です。プレビューで確認できます。追加の変更は「AIで直す」から提案してください。',
  privateBuildWithUrl: 'アプリは下のURLで確認できます。開くにはサインインが必要です。追加の変更は「AIで直す」から提案してください。',
  privatePlan: 'このアプリは公開せずに作成します。',
  denied: '権限を確認できないため、相談の内容を表示できません。',
  stop: 'この実行を停止する',
  stopped: '停止を受け付けました。',
  stopFailed: '停止を確認できませんでした。',
  firstUrl: {
    offer: '確認用のURLを1つ用意できます。開くにはサインインが必要です。共有の設定は変わりません。',
    action: 'URLを用意する',
    accepted: 'URLの準備を受け付けました。使えるようになるまで数分かかることがあります。',
    preparing: 'URLを準備しています。使えるようになるまでお待ちください。',
    ready: 'URLが使えるようになりました。開くにはサインインが必要です。',
    failed: 'URLを用意できませんでした。プロジェクトの管理者にご相談ください。',
    open: 'URLを開く',
    copy: 'URLをコピー',
  },
  hold: {
    CreatorGrantPending: '作成したアプリの開発権限が反映されるのを待っています。',
    SourceIdentityPending: 'アプリの作成元を確認しています。確認が進まない場合は、GitHub 接続の管理者にリポジトリの承認状況を確認してください。',
    DatabaseMigrationPending: 'データベースの変更手続きが必要です。管理者にご相談ください。手続きが終わるまで変更は公開されません。',
  } satisfies Record<NonNullable<BuildDraft['holdReason']>, string>,
}
const en: typeof ja = {
  checkFailed: 'Could not check access to AI development. Please try again.',
  cannotCreate: 'Creating an app with AI requires permission to create apps in this project.',
  environment: 'AI development for app creators is not ready in this project. Ask an administrator to check the environment.',
  policy: 'The project’s review policy does not allow AI app creation.',
  unavailable: 'AI app creation is currently unavailable. Ask an administrator to check the requirements.',
  platform: 'Improve with AI is unavailable for this app. Contact a project administrator.',
  proposal: 'Proposing changes to this app requires development access to the project.',
  unpublished: 'Unpublished',
  signedInOnly: 'Sign-in URL',
  privateBuild: 'The app is unpublished. Check the preview, then use Improve with AI to propose further changes.',
  privateBuildWithUrl: 'Check the app at the URL below. Opening it requires sign-in. Use Improve with AI to propose further changes.',
  privatePlan: 'This app will be created without publishing it.',
  denied: 'We could not verify your access. The conversation is hidden.',
  stop: 'Stop this run',
  stopped: 'Stop request accepted.',
  stopFailed: 'Could not confirm the stop request.',
  firstUrl: {
    offer: 'You can prepare one URL to check the app. Opening it requires sign-in. Sharing settings stay the same.',
    action: 'Prepare URL',
    accepted: 'The URL request was accepted. It can take a few minutes before the URL works.',
    preparing: 'The URL is being prepared. Please wait until it works.',
    ready: 'The URL is ready. Opening it requires sign-in.',
    failed: 'The URL could not be prepared. Contact a project administrator.',
    open: 'Open URL',
    copy: 'Copy URL',
  },
  hold: {
    CreatorGrantPending: 'Waiting for development access to the new app.',
    SourceIdentityPending: 'Checking the source of this app. If this continues, ask the GitHub connection administrator to check repository approval.',
    DatabaseMigrationPending: 'Contact a database administrator. The changes cannot go live until the database update is complete.',
  },
}
export const aiText = localized({ ja, en })

/**
 * A hint only; the server chooses and rechecks the route, including for existing drafts. `canImprove` is the
 * Platform's answer for this exact stack and needs no Console role. The legacy Project route counts only where
 * the Console still offers a conventional contribution (`legacy`: the caller maintains or may propose to the app).
 */
export function canImprove(capabilities: DraftCapabilities | undefined, legacy: boolean) {
  return !!capabilities && (capabilities.canProposeLegacy ? legacy : capabilities.canImprove)
}
