// script.js
// うーこポイント交換所: 14_GenshinOmikujiで貯まったukoPointsを消費して、
// 他サイトのちょっとした特典(sitePerks)と交換する。

import { db } from './firebaseConfig.js';
import {
  doc, collection, runTransaction, increment, Timestamp, serverTimestamp, getDoc,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { onSnapshot } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { query, where, getAggregateFromServer, sum, count } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { ALL_ACHIEVEMENTS as OMIKUJI_ACHIEVEMENTS } from 'https://uko05.github.io/14_GenshinOmikuji/achievements.js';

// ===== ユーザーID(uko05.github.io配下の全サイト共通のlocalStorageキー) =====
const LS_USER_ID = 'genshinOmikuji_userId';
function getUserId() {
  let id = localStorage.getItem(LS_USER_ID);
  if (!id) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    id = 'u_' + Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(LS_USER_ID, id);
  }
  return id;
}

// ===== 交換アイテム一覧(データ駆動。サイトごとにグループ化して表示する。
// 増やす時はSITE_GROUPSに新しいグループ/アイテムを足すだけでよい想定) =====
// siteKey/perkField: 対象サイトのomikujiUsers/{userId}.sitePerks.{siteKey}.{perkField}に
// 永続的に加算していく値。各サイト側はこのフィールドをそのまま自分の基礎値に
// 上乗せして使う(日付リセットは無い、ずっと効き続ける特典)。
// maxRedemptions: 1人が生涯に交換できる回数の上限。nullなら無制限。
// perkType: 'flag'=一度きりの解放フラグ(true固定)。省略時は'amount'を数値加算
// (increment)。'timedBoost'(2026-09-19追加)は少し特殊で、perkFieldにFirestore
// Timestampを書き込み、「その時刻まで効果が続く」形の時限ブースト。durationMsが
// 1回の交換で延びる時間(ミリ秒)。現在の期限が未来ならそこからさらに延長し(スタッキング)、
// 既に切れているか未設定なら「今から」延長する(handleRedeem参照)。

const SITE_GROUPS = [
  {
    siteKey: 'genshinRanking',
    siteNameKey: 'siteGenshinRanking',
    headerBg: '#e3f2fd', // MISSION_GROUPSのgenshinRankingと同じ薄青
    items: [
      {
        id: 'genshinRanking_nation_mode',
        perkField: 'nationRankingUnlocked',
        perkType: 'flag',
        cost: 50,
        maxRedemptions: 1,
        titleKey: 'itemGenshinRankingNationTitle',
        descKey: 'itemGenshinRankingNationDesc',
      },
    ],
  },
  {
    siteKey: 'omikuji',
    siteNameKey: 'siteOmikuji',
    headerBg: '#fff3e0', // うっすら橙
    items: [
      {
        id: 'omikuji_achievement_display',
        perkField: 'achievementDisplayUnlocked',
        perkType: 'flag',
        cost: 50,
        maxRedemptions: 1,
        titleKey: 'itemOmikujiAchDisplayTitle',
        descKey: 'itemOmikujiAchDisplayDesc',
      },
      {
        id: 'omikuji_gacha_ticket',
        perkField: 'gachaTickets',
        amount: 1,
        cost: 50,
        maxRedemptions: null,
        titleKey: 'itemOmikujiGachaTicketTitle',
        descKey: 'itemOmikujiGachaTicketDesc',
      },
      // 持っている裏面もフィードに出す(2026-12-11)。おみくじ側は feed.js drawGachaTransaction。
      // オン・オフはアカウント画面(omikujiUsers.feedSettings)
      {
        id: 'omikuji_dupe_feed_pass',
        perkField: 'dupeFeedUntil',
        perkType: 'timedBoost',
        durationMs: 30 * 24 * 60 * 60 * 1000,
        cost: 1000,
        maxRedemptions: null,
        showUntil: true,
        titleKey: 'itemOmikujiDupeFeedTitle',
        descKey: 'itemOmikujiDupeFeedDesc',
      },
      {
        id: 'omikuji_dupe_feed_milestone',
        perkField: 'dupeFeedMilestone',
        perkType: 'flag',
        cost: 800,
        maxRedemptions: 1,
        titleKey: 'itemOmikujiDupeMilestoneTitle',
        descKey: 'itemOmikujiDupeMilestoneDesc',
      },
      {
        id: 'omikuji_listing_like_unlock',
        perkField: 'listingLikeUnlocked',
        perkType: 'flag',
        cost: 200,
        maxRedemptions: 1,
        titleKey: 'itemOmikujiListingLikeTitle',
        descKey: 'itemOmikujiListingLikeDesc',
      },
      {
        // スタレ裏面ガチャ解放(2026-10-09追加)。14_GenshinOmikujiのガチャにスタレ裏面(sr_***)が
        // 混ざるようになる。一度きり・オフ不可。スタレ裏面はオークションに出品できない。
        id: 'omikuji_starrail_gacha_unlock',
        perkField: 'starRailGachaUnlocked',
        perkType: 'flag',
        cost: 500,
        maxRedemptions: 1,
        titleKey: 'itemOmikujiStarRailTitle',
        descKey: 'itemOmikujiStarRailDesc',
      },
      {
        // 新着裏面の帯(2026-10-31追加)。おみくじの「みんなの結果」の上に、直近30日に追加された裏面の
        // サムネと追加日が横スクロールの1列で並ぶ(14_GenshinOmikuji/newBacks.js)。
        // 2026-10-31に一般公開。
        id: 'omikuji_new_backs_ticker',
        perkField: 'newBacksTickerUnlocked',
        perkType: 'flag',
        cost: 300,
        maxRedemptions: 1,
        titleKey: 'itemOmikujiNewBacksTitle',
        descKey: 'itemOmikujiNewBacksDesc',
      },
      {
        // 願いの結晶(2026-11-01追加)。おみくじの裏面図鑑で、好きな裏面デザインを1枚手に入れられる
        // (14_GenshinOmikuji/wishCrystal.js。持っている裏面も可・スタレ裏面は不可・その1枚は出品不可)。
        // monthlyLimit: 毎月1日(日本時間)に復活する、1か月あたりの交換回数の上限。
        // 2026-11-01に一般公開(3000UP→1500UP)。
        id: 'omikuji_wish_crystal',
        perkField: 'wishCrystals',
        amount: 1,
        cost: 1500,
        maxRedemptions: null,
        monthlyLimit: 1,
        logType: 'wishCrystalBuy', // 交換したことを ukoPointsLog に残す(管理画面の「願いの結晶の履歴」用)
        titleKey: 'itemOmikujiWishCrystalTitle',
        descKey: 'itemOmikujiWishCrystalDesc',
      },
      {
        // 継続のお守り(2026-12-30追加)。おみくじを引き忘れた日があっても、次に引いたときに
        // 忘れた日数分を自動で使って連続日数をつなぐ(忘れた日は日数に足さない。14_GenshinOmikuji/streakGuard.js)。
        // maxHold: 持っていられる個数の上限(sitePerks の今の個数 + 交換する数 がこれを超えると交換できない)。
        id: 'omikuji_streak_guard',
        perkField: 'streakGuards',
        amount: 1,
        cost: 1000, // 2026-12-31: 500UP→1000UP
        maxRedemptions: null,
        monthlyLimit: 1,
        maxHold: 3,
        logType: 'streakGuardBuy',
        titleKey: 'itemOmikujiStreakGuardTitle',
        descKey: 'itemOmikujiStreakGuardDesc',
      },
      {
        id: 'omikuji_like_give_boost',
        perkField: 'likeGiveBoostUntil',
        perkType: 'timedBoost',
        durationMs: 24 * 60 * 60 * 1000,
        cost: 50,
        maxRedemptions: 5,
        titleKey: 'itemOmikujiLikeGiveBoostTitle',
        descKey: 'itemOmikujiLikeGiveBoostDesc',
      },
      {
        id: 'omikuji_like_receive_boost',
        perkField: 'likeReceiveBoostUntil',
        perkType: 'timedBoost',
        durationMs: 24 * 60 * 60 * 1000,
        cost: 50,
        maxRedemptions: 5,
        titleKey: 'itemOmikujiLikeReceiveBoostTitle',
        descKey: 'itemOmikujiLikeReceiveBoostDesc',
      },
    ],
  },
  {
    siteKey: 'accountCenter',
    siteNameKey: 'siteAccountCenter',
    headerBg: '#e8f0fe', // うっすら青
    items: [
      {
        id: 'accountcenter_achievement_setting',
        perkField: 'achievementSettingUnlocked',
        perkType: 'flag',
        cost: 50,
        maxRedemptions: 1,
        titleKey: 'itemAccountAchSettingTitle',
        descKey: 'itemAccountAchSettingDesc',
      },
      {
        id: 'accountcenter_title_regular',
        perkField: 'titleRegularUnlocked',
        perkType: 'flag',
        cost: 250,
        maxRedemptions: 1,
        titleKey: 'itemAccountTitleRegularTitle',
        descKey: 'itemAccountTitleRegularDesc',
      },
      {
        id: 'accountcenter_title_up_champion',
        perkField: 'titleUpChampionUnlocked',
        perkType: 'flag',
        cost: 1000,
        maxRedemptions: 1,
        titleKey: 'itemAccountTitleUpChampionTitle',
        descKey: 'itemAccountTitleUpChampionDesc',
      },
    ],
  },
  {
    siteKey: 'storage17',
    siteNameKey: 'siteStorage',
    headerBg: '#e8f5e9', // うっすら緑
    items: [
      {
        id: 'storage17_extra_daily_upload',
        perkField: 'extraDailyUploads',
        amount: 1,
        cost: 50,
        // 費用管理のため無制限にはせず、+10枚(合計40枚/日)を上限にする
        maxRedemptions: 10,
        titleKey: 'itemStorageExtraUploadTitle',
        descKey: 'itemStorageExtraUploadDesc',
      },
    ],
  },
  // コネクトバトルの「アベンチュリン解放」(2026-10-22〜、管理者・デバッガーだけに表示)は、2026-11-30 にコネバトのガチャ(SSR)へ移したので外した
  {
    siteKey: 'friendBoard',
    siteNameKey: 'siteFriendBoard',
    headerBg: '#fff8e1', // うっすら黄色
    items: [
      {
        id: 'friendboard_chat_plus5',
        perkField: 'permanentExtraChat',
        amount: 5,
        cost: 50,
        maxRedemptions: null,
        titleKey: 'itemFriendBoardChatTitle',
        descKey: 'itemFriendBoardChatDesc',
      },
    ],
  },
  // UPチンチロ(28_UpChinchiro、2026-12-06追加)。使うのはサーバー(24_AccountCenter/functions/chinchiro.js)で、
  // sitePerks.chinchiro.{customRate|autoGames|boost10|boost100} を見る(オート・排出率アップは1試合ごとに1減る)
  {
    siteKey: 'chinchiro',
    siteNameKey: 'siteChinchiro',
    headerBg: '#f3e5d0', // うっすら茶
    items: [
      { id: 'chinchiro_custom_rate', perkField: 'customRate', perkType: 'flag', cost: 500, maxRedemptions: 1, logType: 'chinchiroItemBuy',
        titleKey: 'itemChinchiroCustomRateTitle', descKey: 'itemChinchiroCustomRateDesc' },
      { id: 'chinchiro_auto', perkField: 'autoGames', amount: 10, cost: 100, maxRedemptions: null, logType: 'chinchiroItemBuy',
        titleKey: 'itemChinchiroAutoTitle', descKey: 'itemChinchiroAutoDesc' },
      { id: 'chinchiro_boost10', perkField: 'boost10', amount: 3, cost: 50, maxRedemptions: 5, logType: 'chinchiroItemBuy',
        titleKey: 'itemChinchiroBoost10Title', descKey: 'itemChinchiroBoost10Desc' },
      { id: 'chinchiro_boost100', perkField: 'boost100', amount: 3, cost: 500, maxRedemptions: 5, logType: 'chinchiroItemBuy',
        titleKey: 'itemChinchiroBoost100Title', descKey: 'itemChinchiroBoost100Desc' },
    ],
  },
];

// サイト枠の開閉状態(再描画のたびに<details>を作り直すため、ここで覚えておく)
const openGroups = new Set(SITE_GROUPS.map((g) => g.siteKey));

// ===== UPを貯める方法一覧(データ駆動。SITE_GROUPSと同じくサイトごとにグループ化) =====
// statKey: unlimited(無制限)ミッションの「これまでの達成回数」をomikujiUsersの
//          該当フィールドからそのまま表示する(UPointが直接付与するわけではなく、
//          各サイト側で既に加算されている値を表示するだけ)。
// claimKey: 1回限りミッションの達成判定に使う。omikujiUsers.missionsClaimed.{claimKey}
//           が各サイト側から立てられる想定。
const MISSION_GROUPS = [
  {
    siteKey: 'omikuji',
    siteNameKey: 'siteOmikuji',
    headerBg: '#fff3e0',
    siteUrl: 'https://uko05.github.io/14_GenshinOmikuji/',
    missions: [
      {
        id: 'omikuji_like_given',
        reward: 1,
        unlimited: true,
        statKey: 'totalLikesGiven',
        titleKey: 'missionOmikujiLikeGivenTitle',
        descKey: 'missionOmikujiLikeGivenDesc',
      },
      {
        id: 'omikuji_like_received',
        reward: 2,
        unlimited: true,
        statKey: 'totalLikesReceived',
        titleKey: 'missionOmikujiLikeReceivedTitle',
        descKey: 'missionOmikujiLikeReceivedDesc',
      },
      {
        id: 'omikuji_gacha_draw',
        reward: 30,
        unlimited: false,
        claimKey: 'omikujiGachaDraw',
        titleKey: 'missionOmikujiGachaDrawTitle',
        descKey: 'missionOmikujiGachaDrawDesc',
      },
      {
        id: 'omikuji_gacha_equip',
        reward: 30,
        unlimited: false,
        claimKey: 'omikujiGachaEquip',
        titleKey: 'missionOmikujiGachaEquipTitle',
        descKey: 'missionOmikujiGachaEquipDesc',
      },
      {
        id: 'omikuji_auction_listing',
        reward: 30,
        unlimited: false,
        claimKey: 'omikujiAuctionListing',
        titleKey: 'missionOmikujiAuctionListingTitle',
        descKey: 'missionOmikujiAuctionListingDesc',
      },
      {
        id: 'omikuji_auction_win',
        reward: 30,
        unlimited: false,
        claimKey: 'omikujiAuctionWin',
        titleKey: 'missionOmikujiAuctionWinTitle',
        descKey: 'missionOmikujiAuctionWinDesc',
      },
      {
        id: 'omikuji_ach_grand_skin_collector',
        reward: 500,
        unlimited: false,
        claimKey: 'omikujiAchGrandSkinCollector',
        // 他のミッションと違い、missionsAchievedフラグではなく実績の達成状況そのもので
        // 条件判定する特別枠(交換所の旧omikuji_title_fate_observerアイテムから移行)。
        // UPのみを渡すミッション(称号は付与しない。実績を達成した時点でAccountCenter側の
        // 実績称号「グランドスキンコレクター」自体を設定できるようになるため、それとは別に
        // 「運命の観測者」というボーナス称号をここで重ねて渡す必要が無くなった。
        // 2026-09-17: 元は「運命の観測者」を渡すミッションだったが、より難しい上位実績
        // (gacha_col_200=唯一無二のコレクター)を新設したのに合わせて、両方とも
        // UPのみのミッションに統一した)。
        requiresOmikujiAchievementId: 'gacha_col_100',
        titleKey: 'missionOmikujiGrandSkinCollectorTitle',
        descKey: 'missionOmikujiGrandSkinCollectorDesc',
      },
      {
        id: 'omikuji_ach_peerless_collector',
        reward: 1000,
        unlimited: false,
        claimKey: 'omikujiAchPeerlessCollector',
        // 裏面デザインNo.1〜200を全部収集(gacha_col_200)の上位実績。上と同じくUPのみ。
        requiresOmikujiAchievementId: 'gacha_col_200',
        titleKey: 'missionOmikujiPeerlessCollectorTitle',
        descKey: 'missionOmikujiPeerlessCollectorDesc',
      },
    ],
  },
  {
    siteKey: 'storage17',
    siteNameKey: 'siteStorage',
    headerBg: '#e8f5e9', // SITE_GROUPSのstorage17と同じ薄緑
    siteUrl: 'https://uko05.github.io/17_storage/',
    missions: [
      {
        id: 'storage17_upload',
        reward: 20,
        unlimited: false,
        claimKey: 'storage17Upload',
        titleKey: 'missionStorage17UploadTitle',
        descKey: 'missionStorage17UploadDesc',
      },
    ],
  },
  {
    siteKey: 'genshinRanking',
    siteNameKey: 'siteGenshinRanking',
    headerBg: '#e3f2fd',
    siteUrl: 'https://uko05.github.io/TiersList01/',
    missions: [
      {
        id: 'genshinRankingImage',
        reward: 20,
        unlimited: false,
        claimKey: 'genshinRankingImage',
        titleKey: 'missionGenshinRankingImageTitle',
        descKey: 'missionGenshinRankingImageDesc',
      },
    ],
  },
  {
    siteKey: 'starrailRankingPath',
    siteNameKey: 'siteStarrailRankingPath',
    headerBg: '#fce4ec',
    siteUrl: 'https://uko05.github.io/TiersList02/',
    missions: [
      {
        id: 'starrailRankingPathImage',
        reward: 20,
        unlimited: false,
        claimKey: 'starrailRankingPathImage',
        titleKey: 'missionStarrailRankingPathImageTitle',
        descKey: 'missionStarrailRankingPathImageDesc',
      },
    ],
  },
  {
    siteKey: 'starrailRankingElement',
    siteNameKey: 'siteStarrailRankingElement',
    headerBg: '#f3e5f5',
    siteUrl: 'https://uko05.github.io/TiersList03/',
    missions: [
      {
        id: 'starrailRankingElementImage',
        reward: 20,
        unlimited: false,
        claimKey: 'starrailRankingElementImage',
        titleKey: 'missionStarrailRankingElementImageTitle',
        descKey: 'missionStarrailRankingElementImageDesc',
      },
    ],
  },
  {
    siteKey: 'genshinFreeFormat',
    siteNameKey: 'siteGenshinFreeFormat',
    headerBg: '#e0f7fa',
    siteUrl: 'https://uko05.github.io/genshinFormat04/',
    missions: [
      {
        id: 'genshinFreeFormatImage',
        reward: 20,
        unlimited: false,
        claimKey: 'genshinFreeFormatImage',
        titleKey: 'missionGenshinFreeFormatImageTitle',
        descKey: 'missionGenshinFreeFormatImageDesc',
      },
    ],
  },
  {
    siteKey: 'starrailFreeFormat',
    siteNameKey: 'siteStarrailFreeFormat',
    headerBg: '#ffe0b2',
    siteUrl: 'https://uko05.github.io/starrailFormat05/',
    missions: [
      {
        id: 'starrailFreeFormatImage',
        reward: 20,
        unlimited: false,
        claimKey: 'starrailFreeFormatImage',
        titleKey: 'missionStarrailFreeFormatImageTitle',
        descKey: 'missionStarrailFreeFormatImageDesc',
      },
    ],
  },
  {
    siteKey: 'genshinCheck',
    siteNameKey: 'siteGenshinCheck',
    headerBg: '#e8f5e9',
    siteUrl: 'https://uko05.github.io/genshinCheck06/',
    missions: [
      {
        id: 'genshinCheckImage',
        reward: 20,
        unlimited: false,
        claimKey: 'genshinCheckImage',
        titleKey: 'missionGenshinCheckImageTitle',
        descKey: 'missionGenshinCheckImageDesc',
      },
    ],
  },
  {
    siteKey: 'starrailCheck',
    siteNameKey: 'siteStarrailCheck',
    headerBg: '#fff8e1',
    siteUrl: 'https://uko05.github.io/starrailCheck07/',
    missions: [
      {
        id: 'starrailCheckImage',
        reward: 20,
        unlimited: false,
        claimKey: 'starrailCheckImage',
        titleKey: 'missionStarrailCheckImageTitle',
        descKey: 'missionStarrailCheckImageDesc',
      },
    ],
  },
  {
    siteKey: 'playMaker',
    siteNameKey: 'sitePlayMaker',
    headerBg: '#ede7f6',
    siteUrl: 'https://uko05.github.io/22_PlayMaker/',
    missions: [
      {
        id: 'playMakerImage',
        reward: 20,
        unlimited: false,
        claimKey: 'playMakerImage',
        titleKey: 'missionPlayMakerImageTitle',
        descKey: 'missionPlayMakerImageDesc',
      },
    ],
  },
];
// UPチンチロのミッション(2026-12-06): 遊んだ回数(omikujiUsers.chinchiro.games)で達成を判定する特別枠
MISSION_GROUPS.push({
  siteKey: 'chinchiro',
  siteNameKey: 'siteChinchiro',
  headerBg: '#f3e5d0',
  siteUrl: 'https://uko05.github.io/28_UpChinchiro/',
  missions: [
    { id: 'chinchiro_play1', reward: 50, unlimited: false, claimKey: 'chinchiroPlay1', requiresChinchiroGames: 1,
      titleKey: 'missionChinchiroPlay1Title', descKey: 'missionChinchiroPlay1Desc' },
    { id: 'chinchiro_play10', reward: 500, unlimited: false, claimKey: 'chinchiroPlay10', requiresChinchiroGames: 10,
      titleKey: 'missionChinchiroPlay10Title', descKey: 'missionChinchiroPlay10Desc' },
  ],
});
const missionOpenGroups = new Set(MISSION_GROUPS.map((g) => g.siteKey));

// ===== i18n =====
const i18n = {
  ja: {
    pageTitle: 'うーこポイント交換所',
    headerSub: '貯まったうーこポイント(UP)で、色々なサイトのちょっとした特典と交換できます',
    balanceLabel: '現在の所持UP',
    balanceHint: 'UPは様々なサイトのミッションをクリアすると貯まります',
    itemsTitle: '交換できる特典',
    tabExchange: '交換',
    tabMissions: 'ミッション',
    tabLottery: '宝くじ',
    lotteryTitle: 'UP宝くじ',
    missionsTitle: 'UPを貯める方法',
    missionRewardLabel: (n) => `+${n}UP`,
    missionUnlimitedLabel: '無制限',
    missionAchievedCount: (n) => `達成回数：${n}回`,
    missionOneTimeLabel: '1回限り',
    missionGoToSiteBtn: '移動する',
    missionClaimBtn: '受け取る',
    missionClaimSuccess: (n) => `+${n}UPを受け取りました！`,
    missionNotAchievedYet: 'まだミッションの条件を達成していません。',
    costLabel: (n) => `${n}UP`,
    redeemBtn: '交換する',
    redeemedBtn: '交換済み',
    redeemConfirm: (title, cost) => `「${title}」と${cost}UPを交換しますか？`,
    redeemConfirmQty: (title, qty, totalCost) => `「${title}」を${qty}個、合計${totalCost}UPで交換しますか？`,
    redeemSuccess: (title) => `「${title}」と交換しました！`,
    redeemSuccessQty: (title, qty) => `「${title}」を${qty}個、交換しました！`,
    redeemInsufficientPoints: 'UPが足りません。',
    redeemNoUserDoc: 'まだUPがありません。原神おみくじでいいねをしてUPを貯めてから来てください。',
    redeemFail: '交換に失敗しました。時間をおいて再度お試しください。',
    redeemLimitReached: 'この特典はもう交換できません（交換上限に達しています）。',
    redeemRequirementNotMet: 'まだ交換条件を満たしていません。',
    limitNone: '交換上限：なし',
    limitRemaining: (max, remaining) => `交換上限：\n${max}回（あと${remaining}回）`,
    limitReached: '交換上限に\n達しました',
    limitMonthly: (max, remaining) => `交換上限：\n毎月${max}回（今月あと${remaining}回）`,
    limitMonthlyReached: '今月の交換上限に\n達しました（毎月1日に復活）',
    redeemMonthlyLimitReached: '今月はもう交換できません（毎月1日に復活します）。',
    conditionOmikujiAllAch: (have, total) => `条件：原神おみくじの実績を全部達成する（現在${have}/${total}）`,
    conditionOmikujiSpecificAch: (name) => `条件：原神おみくじの実績「${name}」を達成する`,
    siteFriendBoard: '＃原神フレンド承認板',
    siteConnect: '原壊：コネクトバトル',
    itemConnectAventurineTitle: 'アベンチュリン解放',
    itemConnectAventurineDesc: 'コネクトバトルでアベンチュリンを使えるようになります(一度きり)。',
    itemFriendBoardChatTitle: 'チャット送信可能数 ＋5',
    itemFriendBoardChatDesc: '友達募集サイトのチャット送信可能数を永続的に+5します(何回でも交換できます)。',
    siteAccountCenter: 'アカウント管理',
    itemAccountAchSettingTitle: 'アチーブメント設定を解放',
    itemAccountAchSettingDesc: 'アカウント管理画面で、持っている実績の中から1つ選んで称号として設定できるようになります。',
    itemAccountTitleRegularTitle: 'ゴールド称号「うーこの部屋常連」',
    itemAccountTitleRegularDesc: 'ゴールドレアリティの称号「うーこの部屋常連」を購入します。アカウント管理でいつでも設定できます。',
    itemAccountTitleUpChampionTitle: 'レジェンド称号「UP覇者」',
    itemAccountTitleUpChampionDesc: 'レジェンドレアリティの称号「UP覇者」を購入します。アカウント管理でいつでも設定できます。',
    siteChinchiro: 'UPチンチロ',
    itemChinchiroCustomRateTitle: 'カスタムレートを解放',
    itemChinchiroCustomRateDesc: 'UPチンチロで、200〜500UP(100UP刻み)の卓を選べるようになります。入場ラインはレートの10倍です。',
    itemChinchiroAutoTitle: 'オートモード(10試合)',
    itemChinchiroAutoDesc: 'UPチンチロで、あなたの代わりにサイコロを自動で振ってくれる試合を10試合分もらえます(何回でも交換できます)。',
    itemChinchiroBoost10Title: '排出率アップ(10UP卓・3試合)',
    itemChinchiroBoost10Desc: 'UPチンチロの10UP卓で、あなたの振りでいい役が出やすくなる試合を3試合分もらえます(最大5回まで)。カスタムレートには適用されません。良くなるのはあなたの振りだけで、CPUの振りは変わらないため、CPUがもっと強い役を出して負けることもあります。平均すると得をしやすくなりますが、3試合だと勝ち負けは運で大きく変わります。',
    itemChinchiroBoost100Title: '排出率アップ(100UP卓・3試合)',
    itemChinchiroBoost100Desc: 'UPチンチロの100UP卓で、あなたの振りでいい役が出やすくなる試合を3試合分もらえます(最大5回まで)。カスタムレートには適用されません。良くなるのはあなたの振りだけで、CPUの振りは変わらないため、CPUがもっと強い役を出して負けることもあります。平均すると得をしやすくなりますが、3試合だと勝ち負けは運で大きく変わります。',
    missionChinchiroPlay1Title: 'UPチンチロを1回遊ぼう',
    missionChinchiroPlay1Desc: 'UPチンチロで1回(親が一周するまで)遊びます。',
    missionChinchiroPlay10Title: 'UPチンチロを10回遊ぼう',
    missionChinchiroPlay10Desc: 'UPチンチロで合計10回遊びます。',
    chinchiroProgress: (now, goal) => `いま ${now}／${goal}回`,
    siteStorage: '画像保管庫',
    itemStorageExtraUploadTitle: '1日のアップロード上限 ＋1枚',
    itemStorageExtraUploadDesc: '画像保管庫の1日のアップロード上限を永続的に+1枚します(最大10回まで交換可能、合計で+10枚まで)。',
    siteOmikuji: '原神おみくじ',
    itemOmikujiAchDisplayTitle: 'アチーブメント表示を解放',
    itemOmikujiAchDisplayDesc: 'アカウント管理で設定した称号が、おみくじの「みんなの結果」であなたの名前の横に表示されるようになります。',
    itemGenshinRankingNationTitle: '推しキャラランキング「国別」タブを解放',
    itemGenshinRankingNationDesc: '原神推しキャラランキングで、元素別に加えて国別(モンド/璃月/稲妻/スメール/フォンテーヌ/ナタ/スネージナヤ/ノド＝クライ/その他)でもランキングを作れるようになります。',
    itemOmikujiGachaTicketTitle: 'ガチャ券 ×1',
    itemOmikujiGachaTicketDesc: '原神おみくじの裏面デザインガチャを1回引けるガチャ券と交換します(何回でも交換できます)。',
    itemOmikujiDupeFeedTitle: '持っている裏面も「みんなの結果」に（30日）',
    itemOmikujiDupeFeedDesc: 'ガチャで持っている裏面を引いたときも、「みんなの結果」に1日5件まで流れるようになります（日本時間0時で切り替わり）。交換してから30日有効で、期限が切れたらまた交換できます。オン・オフはアカウント管理で切り替えられます。',
    itemOmikujiDupeMilestoneTitle: '5枚ごとに「○枚目」を「みんなの結果」に',
    itemOmikujiDupeMilestoneDesc: '同じ裏面が5枚目・10枚目・15枚目…になったとき、「○枚目を入手しました！」として「みんなの結果」に流れるようになります（ずっと有効・一度きり）。オン・オフはアカウント管理で切り替えられます。',
    itemActiveUntil: (d) => `${d}まで有効`,
    limitUntilExpired: '期限が切れたら、\nまた交換できます',
    itemOmikujiListingLikeTitle: 'オークション出品へのいいねを解放',
    itemOmikujiListingLikeDesc: '「みんなの結果」に流れるオークション出品のお知らせにも、通常の結果と同じようにいいねできるようになります(永続的な効果です)。',
    itemOmikujiStreakGuardTitle: '継続のお守り',
    itemOmikujiStreakGuardDesc: 'おみくじを引き忘れた日があっても、次に引いたときに自動で使われて連続日数がつながります(忘れた日の分は日数に足されません)。忘れた日数分を持っていないときは使われません。3個まで持てます。',
    limitHoldReached: (max) => `持てるのは${max}個まで\n（使うとまた交換できます）`,
    holdCount: (n, max) => `今 ${n}個 持っています（${max}個まで）`,
    redeemHoldLimitReached: (max) => `持てるのは${max}個までです。`,
    itemOmikujiWishCrystalTitle: '願いの結晶',
    itemOmikujiWishCrystalDesc: 'おみくじの裏面図鑑で、好きな裏面デザインを1枚手に入れられる結晶です。持っている裏面も選べます(スタレ裏面は対象外)。結晶で手に入れた裏面はオークションに出品できません(ダブりの一括売却はできます)。',
    itemOmikujiNewBacksTitle: '新着裏面の帯',
    itemOmikujiNewBacksDesc: 'おみくじの「みんなの結果」の上に、直近30日に追加された裏面デザインが追加日つきで並ぶようになります。新しい裏面が増えたらすぐ分かります(一度きり)。',
    itemOmikujiStarRailTitle: 'スタレ裏面ガチャ解放',
    itemOmikujiStarRailDesc: 'おみくじの裏面ガチャに、スタレ裏面(115種)が混ざるようになります。スタレ裏面はオークションに出品できない、自分で引き当てるしかない特別な裏面です。※交換すると原神の裏面が出る確率が少し(約10%)下がります。一度交換するとずっと有効で、オフにはできません。',
    itemOmikujiLikeGiveBoostTitle: 'アゲいいねUPアップ（24時間）',
    itemOmikujiLikeGiveBoostDesc: '交換してから24時間、他の人の結果にいいねした時にもらえるUPが+1されます(通常1UP→2UPに。最大5回まで交換できます)。',
    itemOmikujiLikeReceiveBoostTitle: 'モラいいねUPアップ（24時間）',
    itemOmikujiLikeReceiveBoostDesc: '交換してから24時間、自分の結果にいいねをもらった時のUPが+1されます(通常2UP→3UPに。最大5回まで交換できます)。',
    missionOmikujiGrandSkinCollectorTitle: '実績「グランドスキンコレクター」達成',
    missionOmikujiGrandSkinCollectorDesc: '原神おみくじの実績「グランドスキンコレクター」（裏面デザインを100種収集する）を達成すると、UPがもらえます。',
    missionOmikujiPeerlessCollectorTitle: '実績「唯一無二のコレクター」達成',
    missionOmikujiPeerlessCollectorDesc: '原神おみくじの実績「唯一無二のコレクター」（裏面デザインNo.1〜200をすべて収集する）を達成すると、UPがもらえます。',
    missionOmikujiLikeGivenTitle: '他人の結果にいいねをする',
    missionOmikujiLikeGivenDesc: '原神おみくじの「みんなの結果」で、他の人の占い結果に「いいね」を押します。',
    missionOmikujiLikeReceivedTitle: '自分の結果にいいねをされる',
    missionOmikujiLikeReceivedDesc: '自分が占った結果に、他の人から「いいね」をもらいます。',
    missionOmikujiGachaDrawTitle: '裏面デザインガチャをひこう',
    missionOmikujiGachaDrawDesc: 'アカウント登録・ログインした状態で、原神おみくじの裏面デザインガチャを1回ひきます。',
    missionOmikujiGachaEquipTitle: '裏面を設定しよう',
    missionOmikujiGachaEquipDesc: 'アカウント登録・ログインした状態で、ガチャで手に入れた裏面デザインをおみくじカードに設定します。',
    missionOmikujiAuctionListingTitle: 'オークションに出品しよう',
    missionOmikujiAuctionListingDesc: 'アカウント登録・ログインした状態で、ガチャで手に入れた裏面デザインをうーこオークションに出品します。',
    missionOmikujiAuctionWinTitle: 'オークションで落札しよう',
    missionOmikujiAuctionWinDesc: 'アカウント登録・ログインした状態で、うーこオークションで入札に競り勝つか、即決購入して出品物を手に入れます。',
    missionStorage17UploadTitle: '画像保管庫に画像を保管しよう',
    missionStorage17UploadDesc: 'アカウント登録・ログインした状態で、画像保管庫に画像を1枚保管します。',
    siteGenshinRanking: '原神推しキャラランキング',
    missionGenshinRankingImageTitle: '画像を1回生成する',
    missionGenshinRankingImageDesc: 'アカウントログインした状態で画像を生成する。',
    siteStarrailRankingPath: 'スタレ推しキャラランキング【運命】',
    missionStarrailRankingPathImageTitle: '画像を1回生成する',
    missionStarrailRankingPathImageDesc: 'アカウントログインした状態で画像を生成する。',
    siteStarrailRankingElement: 'スタレ推しキャラランキング【属性】',
    missionStarrailRankingElementImageTitle: '画像を1回生成する',
    missionStarrailRankingElementImageDesc: 'アカウントログインした状態で画像を生成する。',
    siteGenshinFreeFormat: '原神フリーフォーマット',
    missionGenshinFreeFormatImageTitle: '画像を1回生成する',
    missionGenshinFreeFormatImageDesc: 'アカウントログインした状態で画像を生成する。',
    siteStarrailFreeFormat: 'スタレフリーフォーマット',
    missionStarrailFreeFormatImageTitle: '画像を1回生成する',
    missionStarrailFreeFormatImageDesc: 'アカウントログインした状態で画像を生成する。',
    siteGenshinCheck: '原神チェックシート',
    missionGenshinCheckImageTitle: '画像を1回生成する',
    missionGenshinCheckImageDesc: 'アカウントログインした状態で画像を生成する。',
    siteStarrailCheck: 'スタレチェックシート',
    missionStarrailCheckImageTitle: '画像を1回生成する',
    missionStarrailCheckImageDesc: 'アカウントログインした状態で画像を生成する。',
    sitePlayMaker: '原神・スタレ画面メーカー',
    missionPlayMakerImageTitle: '画像を1回生成する',
    missionPlayMakerImageDesc: 'アカウントログインした状態で画像を生成する。',
  },
  en: {
    pageTitle: 'Uko Point Exchange',
    headerSub: 'Spend your saved-up Uko Points (UP) on small perks across various sites',
    balanceLabel: 'Your current UP',
    balanceHint: 'Earn UP by completing missions across various sites',
    itemsTitle: 'Available Perks',
    tabExchange: 'Exchange',
    tabMissions: 'Missions',
    tabLottery: 'Lottery',
    lotteryTitle: 'UP Lottery',
    missionsTitle: 'Ways to Earn UP',
    missionRewardLabel: (n) => `+${n}UP`,
    missionUnlimitedLabel: 'Unlimited',
    missionAchievedCount: (n) => `Completed ${n} times`,
    missionOneTimeLabel: 'One-time',
    missionGoToSiteBtn: 'Go',
    missionClaimBtn: 'Claim',
    missionClaimSuccess: (n) => `Claimed +${n}UP!`,
    missionNotAchievedYet: "You haven't completed this mission's condition yet.",
    costLabel: (n) => `${n}UP`,
    redeemBtn: 'Redeem',
    redeemedBtn: 'Redeemed',
    redeemConfirm: (title, cost) => `Redeem "${title}" for ${cost}UP?`,
    redeemConfirmQty: (title, qty, totalCost) => `Redeem ${qty}x "${title}" for ${totalCost}UP total?`,
    redeemSuccess: (title) => `Redeemed "${title}"!`,
    redeemSuccessQty: (title, qty) => `Redeemed ${qty}x "${title}"!`,
    redeemInsufficientPoints: 'Not enough UP.',
    redeemNoUserDoc: "You don't have any UP yet. Like some results on Genshin Omikuji first to earn UP.",
    redeemFail: 'Redemption failed. Please try again later.',
    redeemLimitReached: "You've already reached the redemption limit for this perk.",
    redeemRequirementNotMet: "You don't meet the requirements for this yet.",
    limitNone: 'Redemption limit: none',
    limitRemaining: (max, remaining) => `Redemption limit: ${max} (${remaining} left)`,
    limitReached: 'Redemption limit reached',
    limitMonthly: (max, remaining) => `Limit: ${max} per month (${remaining} left this month)`,
    limitMonthlyReached: 'Monthly limit reached (resets on the 1st)',
    redeemMonthlyLimitReached: "You can't redeem this again this month (resets on the 1st).",
    conditionOmikujiAllAch: (have, total) => `Requirement: complete all Genshin Omikuji achievements (currently ${have}/${total})`,
    conditionOmikujiSpecificAch: (name) => `Requirement: complete the Genshin Omikuji achievement "${name}"`,
    siteFriendBoard: '#Genshin Friend Approval Board',
    siteConnect: 'Genshin x Star Rail: Connect Battle',
    itemConnectAventurineTitle: 'Unlock Aventurine',
    itemConnectAventurineDesc: 'Lets you play as Aventurine in Connect Battle (one time).',
    itemFriendBoardChatTitle: 'Chat message limit +5',
    itemFriendBoardChatDesc: "Permanently adds +5 to the friend board's chat message limit (can be redeemed any number of times).",
    siteAccountCenter: 'Account Center',
    itemAccountAchSettingTitle: 'Unlock Achievement Setting',
    itemAccountAchSettingDesc: 'Lets you pick one of your earned achievements as a title on the Account Center page.',
    itemAccountTitleRegularTitle: 'Gold Title: "Room Regular"',
    itemAccountTitleRegularDesc: 'Purchase the gold-rarity title "Room Regular" (うーこの部屋常連). Equip it anytime from Account Center.',
    itemAccountTitleUpChampionTitle: 'Legend Title: "UP Champion"',
    itemAccountTitleUpChampionDesc: 'Purchase the legend-rarity title "UP Champion" (UP覇者). Equip it anytime from Account Center.',
    siteChinchiro: 'UP Chinchiro',
    itemChinchiroCustomRateTitle: 'Unlock custom rates',
    itemChinchiroCustomRateDesc: 'Lets you choose 200–500 UP tables (in steps of 100) in UP Chinchiro. The minimum UP to join is 10x the rate.',
    itemChinchiroAutoTitle: 'Auto mode (10 games)',
    itemChinchiroAutoDesc: 'Get 10 games in UP Chinchiro where the dice are thrown for you automatically (can be redeemed any number of times).',
    itemChinchiroBoost10Title: 'Better odds (10 UP table, 3 games)',
    itemChinchiroBoost10Desc: 'Get 3 games on the 10 UP table in UP Chinchiro where your throws make good hands more often (up to 5 times). Does not apply to custom rates. Only your throws improve; CPU throws stay the same, so you can still lose to a stronger CPU hand. On average it pays off, but over 3 games luck can swing results a lot.',
    itemChinchiroBoost100Title: 'Better odds (100 UP table, 3 games)',
    itemChinchiroBoost100Desc: 'Get 3 games on the 100 UP table in UP Chinchiro where your throws make good hands more often (up to 5 times). Does not apply to custom rates. Only your throws improve; CPU throws stay the same, so you can still lose to a stronger CPU hand. On average it pays off, but over 3 games luck can swing results a lot.',
    missionChinchiroPlay1Title: 'Play UP Chinchiro once',
    missionChinchiroPlay1Desc: 'Play one game of UP Chinchiro (until the dealer has gone around once).',
    missionChinchiroPlay10Title: 'Play UP Chinchiro 10 times',
    missionChinchiroPlay10Desc: 'Play 10 games of UP Chinchiro in total.',
    chinchiroProgress: (now, goal) => `Now ${now}/${goal}`,
    siteStorage: 'Image Storage',
    itemStorageExtraUploadTitle: 'Daily upload limit +1',
    itemStorageExtraUploadDesc: 'Permanently adds +1 to Image Storage\'s daily upload limit (redeemable up to 10 times, for up to +10 total).',
    siteOmikuji: 'Genshin Omikuji',
    itemOmikujiAchDisplayTitle: 'Unlock Achievement Display',
    itemOmikujiAchDisplayDesc: "Shows the title you set on Account Center next to your name on Omikuji's \"Everyone's Results\" feed.",
    itemGenshinRankingNationTitle: 'Unlock "By Nation" tab on Character Ranking',
    itemGenshinRankingNationDesc: 'On Genshin Oshi Character Ranking, lets you build rankings by nation (Mondstadt/Liyue/Inazuma/Sumeru/Fontaine/Natlan/Snezhnaya/Nod-Krai/Other) in addition to by element.',
    itemOmikujiGachaTicketTitle: 'Gacha Ticket ×1',
    itemOmikujiGachaTicketDesc: 'Exchange for one gacha ticket to draw the Genshin Omikuji card-back gacha once (redeemable any number of times).',
    itemOmikujiDupeFeedTitle: 'Post owned backs to the feed (30 days)',
    itemOmikujiDupeFeedDesc: 'When you draw a card back you already own, it is also posted to the feed, up to 5 per day (resets at 0:00 JST). Lasts 30 days; you can redeem again after it expires. Turn it on/off in Account settings.',
    itemOmikujiDupeMilestoneTitle: 'Post every 5th copy to the feed',
    itemOmikujiDupeMilestoneDesc: 'When you get your 5th, 10th, 15th... copy of the same back, it is posted to the feed as "copy #N" (permanent, one-time). Turn it on/off in Account settings.',
    itemActiveUntil: (d) => `Active until ${d}`,
    limitUntilExpired: 'You can redeem again\nafter it expires',
    itemOmikujiListingLikeTitle: 'Unlock Auction Listing Likes',
    itemOmikujiListingLikeDesc: 'Lets you like auction listing posts on the "Everyone\'s Results" feed, just like regular results (permanent effect).',
    itemOmikujiStreakGuardTitle: 'Streak Charm',
    itemOmikujiStreakGuardDesc: 'If you forget to draw your omikuji, the charm is used automatically the next time you draw and your streak continues (the missed days are not added). It is not used if you do not have enough charms for the missed days. You can hold up to 3.',
    limitHoldReached: (max) => `You can hold up to ${max}\n(use one to redeem again)`,
    holdCount: (n, max) => `You have ${n} (max ${max})`,
    redeemHoldLimitReached: (max) => `You can hold up to ${max}.`,
    itemOmikujiWishCrystalTitle: 'Wish Crystal',
    itemOmikujiWishCrystalDesc: 'Lets you get one card-back design of your choice from the omikuji card-back collection, even one you already own (Star Rail backs excluded). Card backs obtained this way cannot be listed on the auction (they can still be bulk-sold as duplicates).',
    itemOmikujiNewBacksTitle: 'New Card Backs Ticker',
    itemOmikujiNewBacksDesc: 'Shows the card-back designs added in the last 30 days, with the date each was added, above "Everyone’s Results" on the omikuji site (one time).',
    itemOmikujiStarRailTitle: 'Unlock Star Rail Card-Back Gacha',
    itemOmikujiStarRailDesc: 'Adds Star Rail card backs (115 designs) to the omikuji card-back gacha. They cannot be listed on the auction — you can only get them by drawing yourself. Note: Genshin card backs become slightly (about 10%) less likely. This is permanent and cannot be turned off.',
    itemOmikujiLikeGiveBoostTitle: '+1UP per Like Given (24h)',
    itemOmikujiLikeGiveBoostDesc: 'For 24 hours after redeeming, you get +1UP when you like someone else\'s result (normally 1UP → 2UP. Redeemable up to 5 times).',
    itemOmikujiLikeReceiveBoostTitle: '+1UP per Like Received (24h)',
    itemOmikujiLikeReceiveBoostDesc: 'For 24 hours after redeeming, you get +1UP when someone likes your result (normally 2UP → 3UP. Redeemable up to 5 times).',
    missionOmikujiGrandSkinCollectorTitle: 'Complete "Grand Skin Collector"',
    missionOmikujiGrandSkinCollectorDesc: 'Complete the Genshin Omikuji achievement "Grand Skin Collector" (collect 100 card-back designs) and you\'ll get UP.',
    missionOmikujiPeerlessCollectorTitle: 'Complete "Peerless Collector"',
    missionOmikujiPeerlessCollectorDesc: 'Complete the Genshin Omikuji achievement "Peerless Collector" (collect all card-back designs No.1–200) and you\'ll get UP.',
    missionOmikujiLikeGivenTitle: 'Like someone else\'s result',
    missionOmikujiLikeGivenDesc: 'On Genshin Omikuji\'s "Everyone\'s Results", tap "like" on another person\'s fortune.',
    missionOmikujiLikeReceivedTitle: 'Get your result liked',
    missionOmikujiLikeReceivedDesc: 'Have someone else "like" your own fortune result.',
    missionOmikujiGachaDrawTitle: 'Draw the card-back gacha',
    missionOmikujiGachaDrawDesc: 'While registered and logged in, draw the card-back design gacha once on Genshin Omikuji.',
    missionOmikujiGachaEquipTitle: 'Set a card back',
    missionOmikujiGachaEquipDesc: 'While registered and logged in, set a card-back design you got from the gacha on your fortune card.',
    missionOmikujiAuctionListingTitle: 'List something on the auction',
    missionOmikujiAuctionListingDesc: 'While registered and logged in, list a card-back design you got from the gacha on Uko Auction.',
    missionOmikujiAuctionWinTitle: 'Win an auction',
    missionOmikujiAuctionWinDesc: 'While registered and logged in, win an item on Uko Auction by outbidding others or buying it now.',
    missionStorage17UploadTitle: 'Save an image to the Image Storage',
    missionStorage17UploadDesc: 'While registered and logged in, save one image to the Image Storage.',
    siteGenshinRanking: 'Genshin Oshi Character Ranking',
    missionGenshinRankingImageTitle: 'Generate an image once',
    missionGenshinRankingImageDesc: 'Generate an image while logged into your account.',
    siteStarrailRankingPath: 'Honkai: Star Rail Oshi Character Ranking【Path】',
    missionStarrailRankingPathImageTitle: 'Generate an image once',
    missionStarrailRankingPathImageDesc: 'Generate an image while logged into your account.',
    siteStarrailRankingElement: 'Honkai: Star Rail Oshi Character Ranking【Element】',
    missionStarrailRankingElementImageTitle: 'Generate an image once',
    missionStarrailRankingElementImageDesc: 'Generate an image while logged into your account.',
    siteGenshinFreeFormat: 'Genshin Free Format',
    missionGenshinFreeFormatImageTitle: 'Generate an image once',
    missionGenshinFreeFormatImageDesc: 'Generate an image while logged into your account.',
    siteStarrailFreeFormat: 'Star Rail Free Format',
    missionStarrailFreeFormatImageTitle: 'Generate an image once',
    missionStarrailFreeFormatImageDesc: 'Generate an image while logged into your account.',
    siteGenshinCheck: 'Genshin Check Sheet',
    missionGenshinCheckImageTitle: 'Generate an image once',
    missionGenshinCheckImageDesc: 'Generate an image while logged into your account.',
    siteStarrailCheck: 'Star Rail Check Sheet',
    missionStarrailCheckImageTitle: 'Generate an image once',
    missionStarrailCheckImageDesc: 'Generate an image while logged into your account.',
    sitePlayMaker: 'Genshin/Star Rail Screen Maker',
    missionPlayMakerImageTitle: 'Generate an image once',
    missionPlayMakerImageDesc: 'Generate an image while logged into your account.',
  },
};
function currentLang() {
  return document.documentElement.lang === 'en' ? 'en' : 'ja';
}
function s() { return i18n[currentLang()]; }

function applyLang(lang) {
  document.documentElement.lang = lang;
  const dict = i18n[lang] || i18n.ja;
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const val = dict[el.dataset.i18n];
    if (typeof val === 'string') el.textContent = val;
  });
  localStorage.setItem('lang', lang);
  renderSiteGroups();
  renderMissionGroups();
}

function initLangSwitch() {
  const saved = localStorage.getItem('lang') || 'ja';
  const radio = document.querySelector(`input[name="lang"][value="${saved}"]`);
  if (radio) radio.checked = true;
  applyLang(saved);
  document.querySelectorAll('input[name="lang"]').forEach((r) => {
    r.addEventListener('change', (e) => applyLang(e.target.value));
  });
}

// ===== 所持UPのリアルタイム表示 =====
let latestUkoPoints = 0;
let latestRedemptionCounts = {};
// 毎月の交換回数(monthlyLimit のあるアイテム用、2026-11-01追加)。{ itemId: { month: '2026-11', count: 1 } }
let latestMonthlyRedemptions = {};
// 日本時間の年月('2026-11')。毎月1日の0時(日本時間)に切り替わる
function jstMonth() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 7);
}
function monthlyUsedFrom(map, itemId) {
  const m = map?.[itemId];
  return m && m.month === jstMonth() ? (m.count || 0) : 0;
}
// perkTypeが省略(=数値加算/amount)のアイテムだけ、-/+で個数を選んでまとめて交換できる
// (2026-09-20追加。ガチャ券を1枚ずつしか交換できないのが手間、という要望から)。
// item.idごとに選択中の個数を保持する(既定1、残高やmaxRedemptionsが変わるたびに
// buildItemCard側でクランプする)。
const redeemQtyByItemId = new Map();
let latestOmikujiAchievements = [];
let latestMissionStats = {};
let latestMissionsClaimed = {};
let latestMissionsAchieved = {};
let latestOmikujiPerks = {};     // sitePerks.omikuji(期限つきの品の「○まで有効」表示用)
let latestChinchiroGames = 0;   // UPチンチロで遊んだ回数(ミッションの判定用)

function hasAllOmikujiAchievements() {
  return OMIKUJI_ACHIEVEMENTS.every((a) => latestOmikujiAchievements.includes(a.id));
}

// 通常の一度きりミッションはmissionsAchieved.{claimKey}という外部サイト側から立てる
// フラグで判定するが、requiresOmikujiAchievementIdを持つ特別枠(グランドスキン
// コレクター/唯一無二のコレクター)だけは指定した実績1つを達成済みかどうかで判定する
// (交換アイテムだった頃のrequirementMetと同じ発想だが、「全実績達成」ではなく
// 特定の実績1つに固定している。理由はomikuji_ach_grand_skin_collectorの
// 定義コメント参照)。
function isMissionAchievedCached(mission) {
  if (mission.requiresChinchiroGames) return latestChinchiroGames >= mission.requiresChinchiroGames;
  if (mission.requiresOmikujiAchievementId) return latestOmikujiAchievements.includes(mission.requiresOmikujiAchievementId);
  return !!latestMissionsAchieved[mission.claimKey];
}
// handleMissionClaimのトランザクション内で使う版(tx.get()した最新dataを見る)。
function isMissionAchievedFromData(mission, data) {
  if (mission.requiresChinchiroGames) return (Number(data.chinchiro?.games) || 0) >= mission.requiresChinchiroGames;
  if (mission.requiresOmikujiAchievementId) {
    const myAchievements = data.achievements || [];
    return myAchievements.includes(mission.requiresOmikujiAchievementId);
  }
  return !!data.missionsAchieved?.[mission.claimKey];
}

function startBalanceListener() {
  const el = document.getElementById('balance-count');
  onSnapshot(doc(db, 'omikujiUsers', getUserId()), (snap) => {
    const data = snap.exists() ? snap.data() : {};
    latestUkoPoints = data.ukoPoints || 0;
    latestRedemptionCounts = data.redemptionCounts || {};
    latestMonthlyRedemptions = data.monthlyRedemptions || {};
    latestOmikujiAchievements = data.achievements || [];
    latestMissionStats = {
      totalLikesGiven: data.totalLikesGiven || 0,
      totalLikesReceived: data.totalLikesReceived || 0,
    };
    latestMissionsClaimed = data.missionsClaimed || {};
    latestMissionsAchieved = data.missionsAchieved || {};
    latestChinchiroGames = Number(data.chinchiro?.games) || 0;
    latestOmikujiPerks = data.sitePerks?.omikuji || {};
    if (el) el.textContent = latestUkoPoints;
    renderSiteGroups();
    renderMissionGroups();
  }, (e) => console.error('[upoint] balance listen failed', e));
}

// ===== サイト別グループ+交換アイテムの描画 =====
function buildItemCard(item, siteKey) {
  const t = s();
  const card = document.createElement('div');
  card.className = 'item-card';

  const redeemedCount = latestRedemptionCounts[item.id] || 0;
  const monthlyUsed = monthlyUsedFrom(latestMonthlyRedemptions, item.id);
  const monthlyReached = item.monthlyLimit != null && monthlyUsed >= item.monthlyLimit;
  // 期限つきの品(showUntil)は、期限が切れるまで「交換済み」にする(2026-12-11 ユーザーの希望)
  const activeUntilMs = item.showUntil ? ((siteKey === 'omikuji' ? latestOmikujiPerks : {})[item.perkField]?.toMillis?.() || 0) : 0;
  const stillActive = activeUntilMs > Date.now();
  // 持っていられる個数の上限(maxHold、2026-12-30追加。今はおみくじの品だけ)
  const heldNow = item.maxHold != null ? Math.max(0, Number((siteKey === 'omikuji' ? latestOmikujiPerks : {})[item.perkField]) || 0) : 0;
  const holdReached = item.maxHold != null && heldNow >= item.maxHold;
  const limitReached = (item.maxRedemptions != null && redeemedCount >= item.maxRedemptions) || monthlyReached || stillActive || holdReached;
  const requirementMet = !item.requiresAllOmikujiAchievements || hasAllOmikujiAchievements();

  const cost = document.createElement('span');
  cost.className = 'item-cost';
  const costNum = document.createElement('span');
  costNum.textContent = item.cost;
  const costUnit = document.createElement('span');
  costUnit.className = 'item-cost-unit';
  costUnit.textContent = 'UP';
  cost.appendChild(costNum);
  cost.appendChild(costUnit);
  card.appendChild(cost);

  const info = document.createElement('div');
  info.className = 'item-info';
  const title = document.createElement('p');
  title.className = 'item-title';
  title.textContent = t[item.titleKey];
  info.appendChild(title);
  const desc = document.createElement('p');
  desc.className = 'item-desc';
  desc.textContent = t[item.descKey];
  info.appendChild(desc);
  if (item.showUntil) {
    const untilMs = (siteKey === 'omikuji' ? latestOmikujiPerks : {})[item.perkField]?.toMillis?.() || 0;
    if (untilMs > Date.now()) {
      const d = new Date(untilMs);
      const until = document.createElement('p');
      until.className = 'item-desc item-condition';
      until.textContent = t.itemActiveUntil(`${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`);
      info.appendChild(until);
    }
  }
  if (item.maxHold != null) {
    const held = document.createElement('p');
    held.className = 'item-desc item-condition';
    held.textContent = t.holdCount(heldNow, item.maxHold);
    info.appendChild(held);
  }
  if (item.requiresAllOmikujiAchievements) {
    const have = OMIKUJI_ACHIEVEMENTS.filter((a) => latestOmikujiAchievements.includes(a.id)).length;
    const condition = document.createElement('p');
    condition.className = 'item-desc item-condition';
    condition.textContent = t.conditionOmikujiAllAch(have, OMIKUJI_ACHIEVEMENTS.length);
    info.appendChild(condition);
  }
  card.appendChild(info);

  const action = document.createElement('div');
  action.className = 'item-action';

  // 個数選択(-/+): perkTypeが省略(=数値をそのまま加算するamount型)のアイテムだけ対象。
  // flag(一度きりの解放)・timedBoost(期限延長)は「個数」という概念に馴染まないため、
  // 従来通り1回ずつのボタンのまま(2026-09-20追加、ガチャ券を1枚ずつしか交換できず
  // 面倒という要望から)。
  const isQtyItem = item.perkType == null && !limitReached && requirementMet;
  let qty = 1;
  if (isQtyItem) {
    const maxByBalance = Math.floor(latestUkoPoints / item.cost);
    let maxByLimit = item.maxRedemptions != null ? Math.max(0, item.maxRedemptions - redeemedCount) : Infinity;
    if (item.monthlyLimit != null) maxByLimit = Math.min(maxByLimit, Math.max(0, item.monthlyLimit - monthlyUsed));
    if (item.maxHold != null) maxByLimit = Math.min(maxByLimit, Math.max(0, item.maxHold - heldNow));
    const maxQty = Math.max(0, Math.min(maxByBalance, maxByLimit));
    qty = Math.min(Math.max(redeemQtyByItemId.get(item.id) ?? 1, 1), Math.max(maxQty, 1));
    redeemQtyByItemId.set(item.id, qty);

    const qtyRow = document.createElement('div');
    qtyRow.className = 'item-qty-row';

    const minusBtn = document.createElement('button');
    minusBtn.type = 'button';
    minusBtn.className = 'item-qty-btn';
    minusBtn.textContent = '－';
    minusBtn.disabled = qty <= 1;
    minusBtn.addEventListener('click', () => {
      redeemQtyByItemId.set(item.id, Math.max(1, qty - 1));
      renderSiteGroups();
    });
    qtyRow.appendChild(minusBtn);

    const qtyValue = document.createElement('span');
    qtyValue.className = 'item-qty-value';
    qtyValue.textContent = String(qty);
    qtyRow.appendChild(qtyValue);

    const plusBtn = document.createElement('button');
    plusBtn.type = 'button';
    plusBtn.className = 'item-qty-btn';
    plusBtn.textContent = '＋';
    plusBtn.disabled = qty >= maxQty;
    plusBtn.addEventListener('click', () => {
      redeemQtyByItemId.set(item.id, Math.min(maxQty, qty + 1));
      renderSiteGroups();
    });
    qtyRow.appendChild(plusBtn);

    action.appendChild(qtyRow);
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'item-redeem-btn';
  btn.classList.toggle('item-redeem-btn-done', limitReached);
  btn.classList.toggle('item-redeem-btn-insufficient', !limitReached && (!requirementMet || latestUkoPoints < item.cost * qty));
  btn.textContent = limitReached ? t.redeemedBtn : t.redeemBtn;
  btn.disabled = latestUkoPoints < item.cost * qty || limitReached || !requirementMet;
  btn.addEventListener('click', () => handleRedeem(item, siteKey, qty));
  action.appendChild(btn);

  if (isQtyItem && qty > 1) {
    const totalCost = document.createElement('p');
    totalCost.className = 'item-qty-total';
    totalCost.textContent = t.costLabel(item.cost * qty);
    action.appendChild(totalCost);
  }

  const limit = document.createElement('p');
  limit.className = 'item-limit';
  if (holdReached) {
    limit.textContent = t.limitHoldReached(item.maxHold);
  } else if (monthlyReached) {
    limit.textContent = t.limitMonthlyReached;
  } else if (stillActive) {
    limit.textContent = t.limitUntilExpired;
  } else if (limitReached) {
    limit.textContent = t.limitReached;
  } else if (item.monthlyLimit != null) {
    limit.textContent = t.limitMonthly(item.monthlyLimit, item.monthlyLimit - monthlyUsed);
  } else if (item.maxRedemptions == null) {
    limit.textContent = t.limitNone;
  } else {
    limit.textContent = t.limitRemaining(item.maxRedemptions, item.maxRedemptions - redeemedCount);
  }
  action.appendChild(limit);

  card.appendChild(action);

  return card;
}

// まだ一般に出さない項目(visibleRoles)の表示判定用ロール(sharedUserRoles。admin / debugger / general)
let myRole = 'general';
getDoc(doc(db, 'sharedUserRoles', getUserId())).then((snap) => {
  const d = snap.exists() ? snap.data() : {};
  myRole = d.role || (d.debugConnect ? 'debugger' : 'general');
  if (myRole !== 'general') renderSiteGroups();
  const lb = document.getElementById('tab-btn-lottery');
  if (lb) lb.hidden = !isLotteryVisible();
  // ?tab=lottery で開かれたら(おみくじのフィードの宝くじの投稿から)、宝くじタブを開く(2026-11-17)
  if (lb && !lb.hidden && new URLSearchParams(location.search).get('tab') === 'lottery') lb.click();
}).catch((e) => console.error('[upoint] role load failed', e));
const isItemVisible = (item) => !item.visibleRoles || item.visibleRoles.includes(myRole);

function renderSiteGroups() {
  const list = document.getElementById('site-group-list');
  if (!list) return;
  const t = s();
  list.innerHTML = '';

  SITE_GROUPS.forEach((group) => {
    const visibleItems = group.items.filter(isItemVisible);
    if (!visibleItems.length) return;
    const details = document.createElement('details');
    details.className = 'site-group';
    details.open = openGroups.has(group.siteKey);
    details.addEventListener('toggle', () => {
      if (details.open) openGroups.add(group.siteKey);
      else openGroups.delete(group.siteKey);
    });

    const summary = document.createElement('summary');
    summary.className = 'site-group-header';
    summary.textContent = t[group.siteNameKey];
    if (group.headerBg) summary.style.background = group.headerBg;
    details.appendChild(summary);

    const itemsDiv = document.createElement('div');
    itemsDiv.className = 'site-group-items';
    visibleItems.forEach((item) => itemsDiv.appendChild(buildItemCard(item, group.siteKey)));
    details.appendChild(itemsDiv);

    list.appendChild(details);
  });
}

// ===== ミッション一覧の描画(交換所グループと同じ見た目)
// 一度きりミッション(claimKeyあり)はソシャゲ方式の2段階:
//   ①未達成 → 「移動する」ボタンでサイトへ移動
//   ②条件達成済み(missionsAchieved) → 「受け取る」ボタンでUP受け取り(この時初めてukoPoints加算)
// 受け取り済み(missionsClaimed)になったミッションは一覧から消える(renderMissionGroupsでフィルタ)。
// 無制限ミッション(おみくじのいいね等)はその場でUPが付与される既存仕様のため、
// 受け取るボタンは無く常に「移動する」+達成回数を表示する。 =====
function buildMissionCard(mission, siteUrl) {
  const t = s();
  const card = document.createElement('div');
  card.className = 'item-card';

  const reward = document.createElement('span');
  reward.className = 'item-reward';
  const rewardNum = document.createElement('span');
  rewardNum.textContent = t.missionRewardLabel(mission.reward);
  reward.appendChild(rewardNum);
  card.appendChild(reward);

  const info = document.createElement('div');
  info.className = 'item-info';
  const title = document.createElement('p');
  title.className = 'item-title';
  title.textContent = t[mission.titleKey];
  info.appendChild(title);
  const desc = document.createElement('p');
  desc.className = 'item-desc';
  desc.textContent = t[mission.descKey];
  info.appendChild(desc);
  if (mission.requiresOmikujiAchievementId) {
    const targetAch = OMIKUJI_ACHIEVEMENTS.find((a) => a.id === mission.requiresOmikujiAchievementId);
    const targetName = targetAch ? (currentLang() === 'en' ? targetAch.nameEn : targetAch.name) : mission.requiresOmikujiAchievementId;
    const condition = document.createElement('p');
    condition.className = 'item-desc item-condition';
    condition.textContent = t.conditionOmikujiSpecificAch(targetName);
    info.appendChild(condition);
  }
  if (mission.requiresChinchiroGames > 1) {
    const prog = document.createElement('p');
    prog.className = 'item-desc item-condition';
    prog.textContent = t.chinchiroProgress(Math.min(latestChinchiroGames, mission.requiresChinchiroGames), mission.requiresChinchiroGames);
    info.appendChild(prog);
  }
  card.appendChild(info);

  const action = document.createElement('div');
  action.className = 'item-action';

  const gotoBtn = () => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'item-mission-btn item-mission-btn-goto';
    btn.textContent = t.missionGoToSiteBtn;
    btn.addEventListener('click', () => window.open(siteUrl, '_blank', 'noopener'));
    return btn;
  };

  if (mission.unlimited) {
    action.appendChild(gotoBtn());
    const status = document.createElement('p');
    status.className = 'item-mission-status';
    status.textContent = `${t.missionUnlimitedLabel}\n${t.missionAchievedCount(latestMissionStats[mission.statKey] || 0)}`;
    action.appendChild(status);
  } else if (isMissionAchievedCached(mission)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'item-mission-btn item-mission-btn-claim';
    btn.textContent = t.missionClaimBtn;
    btn.addEventListener('click', () => handleMissionClaim(mission));
    action.appendChild(btn);
  } else {
    action.appendChild(gotoBtn());
    const status = document.createElement('p');
    status.className = 'item-mission-status';
    status.textContent = t.missionOneTimeLabel;
    action.appendChild(status);
  }

  card.appendChild(action);

  return card;
}

function renderMissionGroups() {
  const list = document.getElementById('mission-group-list');
  if (!list) return;
  const t = s();
  list.innerHTML = '';

  MISSION_GROUPS.forEach((group) => {
    // 一度きりミッションは受け取り済みになったら一覧から消す。
    // 全部受け取り済みならグループごと非表示にする。
    const visibleMissions = group.missions.filter(
      (m) => m.unlimited || !latestMissionsClaimed[m.claimKey],
    );
    if (visibleMissions.length === 0) return;

    const details = document.createElement('details');
    details.className = 'site-group';
    details.open = missionOpenGroups.has(group.siteKey);
    details.addEventListener('toggle', () => {
      if (details.open) missionOpenGroups.add(group.siteKey);
      else missionOpenGroups.delete(group.siteKey);
    });

    const summary = document.createElement('summary');
    summary.className = 'site-group-header';
    summary.textContent = t[group.siteNameKey];
    if (group.headerBg) summary.style.background = group.headerBg;
    details.appendChild(summary);

    const itemsDiv = document.createElement('div');
    itemsDiv.className = 'site-group-items';
    visibleMissions.forEach((mission) => itemsDiv.appendChild(buildMissionCard(mission, group.siteUrl)));
    details.appendChild(itemsDiv);

    list.appendChild(details);
  });
}

// ===== ミッション報酬の受け取り(条件達成済み → 受け取り済みへ、この時にukoPointsを加算) =====
async function handleMissionClaim(mission) {
  const t = s();
  const userId = getUserId();
  const ref = doc(db, 'omikujiUsers', userId);

  try {
    const claimed = await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) throw new Error('NO_USER_DOC');
      const data = snap.data();
      if (data.missionsClaimed?.[mission.claimKey]) return false; // 二重クリック対策
      if (!isMissionAchievedFromData(mission, data)) throw new Error('NOT_ACHIEVED');

      const updates = {
        ukoPoints: increment(mission.reward),
        [`missionsClaimed.${mission.claimKey}`]: true,
      };
      // 運命の観測者のような、UPだけでなく称号(sitePerksのflag)も一緒に付与する特別枠
      if (mission.perkSiteKey && mission.perkField) {
        updates[`sitePerks.${mission.perkSiteKey}.${mission.perkField}`] = true;
      }
      tx.update(ref, updates);
      // UP取得履歴(管理者画面用の監査ログ、2026-09-19追加)。トランザクション内では
      // addDoc()が使えないため、事前にdoc(collection(...))でrefを作りtx.set()する。
      tx.set(doc(collection(db, 'ukoPointsLog')), {
        userId, amount: mission.reward, type: 'missionClaim',
        meta: { claimKey: mission.claimKey }, createdAt: serverTimestamp(),
      });
      return true;
    });
    if (claimed) showToast(t.missionClaimSuccess(mission.reward), false);
  } catch (e) {
    if (e.message === 'NO_USER_DOC') {
      showToast(t.redeemNoUserDoc, true);
    } else if (e.message === 'NOT_ACHIEVED') {
      showToast(t.missionNotAchievedYet, true);
    } else {
      console.error('[upoint] mission claim failed', e);
      showToast(t.redeemFail, true);
    }
  }
}

// ===== タブ切り替え =====
function initTabs() {
  const buttons = document.querySelectorAll('.tab-btn');
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      buttons.forEach((b) => b.classList.toggle('active', b === btn));
      document.getElementById('tab-panel-exchange').hidden = tab !== 'exchange';
      document.getElementById('tab-panel-missions').hidden = tab !== 'missions';
      document.getElementById('tab-panel-lottery').hidden = tab !== 'lottery';
      if (tab === 'lottery') loadLottery();
    });
  });
}

// qty(2026-09-20追加): perkType省略(=amount型)のアイテムだけ、-/+で選んだ個数を
// まとめて1回のトランザクションで交換する。flag/timedBoostはstepper UI自体を
// 出していないので常に1のまま渡ってくる。
async function handleRedeem(item, siteKey, qty = 1) {
  const t = s();
  const title = t[item.titleKey];
  const isQtyItem = item.perkType == null;
  const effectiveQty = isQtyItem ? Math.max(1, Math.floor(qty)) : 1;
  const totalCost = item.cost * effectiveQty;
  const confirmMsg = effectiveQty > 1
    ? t.redeemConfirmQty(title, effectiveQty, totalCost)
    : t.redeemConfirm(title, totalCost);
  if (!confirm(confirmMsg)) return;

  const userId = getUserId();
  const ref = doc(db, 'omikujiUsers', userId);

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) throw new Error('NO_USER_DOC');
      const data = snap.data();
      const points = data.ukoPoints || 0;
      if (points < totalCost) throw new Error('INSUFFICIENT_POINTS');

      if (item.showUntil && (data.sitePerks?.[siteKey]?.[item.perkField]?.toMillis?.() || 0) > Date.now()) {
        throw new Error('STILL_ACTIVE');
      }
      const redeemedCount = data.redemptionCounts?.[item.id] || 0;
      if (item.maxRedemptions != null && redeemedCount + effectiveQty > item.maxRedemptions) {
        throw new Error('REDEMPTION_LIMIT_REACHED');
      }
      // 毎月の上限(monthlyLimit)。月が変わっていれば0回から数え直す
      const month = jstMonth();
      const monthlyUsedNow = monthlyUsedFrom(data.monthlyRedemptions, item.id);
      if (item.monthlyLimit != null && monthlyUsedNow + effectiveQty > item.monthlyLimit) {
        throw new Error('MONTHLY_LIMIT_REACHED');
      }

      if (item.maxHold != null) {
        const held = Number(data.sitePerks?.[siteKey]?.[item.perkField]) || 0;
        if (held + item.amount * effectiveQty > item.maxHold) throw new Error('HOLD_LIMIT_REACHED');
      }

      if (item.requiresAllOmikujiAchievements) {
        const myAchievements = data.achievements || [];
        const allDone = OMIKUJI_ACHIEVEMENTS.every((a) => myAchievements.includes(a.id));
        if (!allDone) throw new Error('REQUIREMENT_NOT_MET');
      }

      // 永続的に効く特典なので、対象サイト側のフィールドへそのまま加算していく
      // (日付での期限切れは無い)。perkType:'flag'の項目は数値加算ではなく
      // true を直接立てるだけの一度きりの解放フラグとして扱う(qtyは無視)。
      // perkType:'timedBoost'は時限ブースト(SITE_GROUPSの解説コメント参照、qtyは
      // 無視しdurationMs分だけ延長)。それ以外(amount型)はamount×effectiveQtyを加算する。
      let perkValue;
      if (item.perkType === 'flag') {
        perkValue = true;
      } else if (item.perkType === 'timedBoost') {
        const currentExpiryMs = data.sitePerks?.[siteKey]?.[item.perkField]?.toMillis?.() || 0;
        const baseMs = Math.max(currentExpiryMs, Date.now());
        perkValue = Timestamp.fromMillis(baseMs + item.durationMs);
      } else {
        perkValue = increment(item.amount * effectiveQty);
      }
      tx.update(ref, {
        ukoPoints: increment(-totalCost),
        [`sitePerks.${siteKey}.${item.perkField}`]: perkValue,
        [`redemptionCounts.${item.id}`]: increment(effectiveQty),
        ...(item.monthlyLimit != null
          ? { [`monthlyRedemptions.${item.id}`]: { month, count: monthlyUsedNow + effectiveQty } }
          : {}),
      });
      // logType のあるアイテムだけ、交換したことを記録する(UPは減るので金額はマイナス)
      if (item.logType) {
        tx.set(doc(collection(db, 'ukoPointsLog')), {
          userId, amount: -totalCost, type: item.logType,
          meta: { itemId: item.id, itemName: s()[item.titleKey] || item.id, qty: effectiveQty, userName: data.name || '' },
          createdAt: serverTimestamp(),
        });
      }
    });
    redeemQtyByItemId.delete(item.id);
    showToast(effectiveQty > 1 ? t.redeemSuccessQty(title, effectiveQty) : t.redeemSuccess(title), false);
  } catch (e) {
    if (e.message === 'NO_USER_DOC') {
      showToast(t.redeemNoUserDoc, true);
    } else if (e.message === 'INSUFFICIENT_POINTS') {
      showToast(t.redeemInsufficientPoints, true);
    } else if (e.message === 'REDEMPTION_LIMIT_REACHED' || e.message === 'STILL_ACTIVE') {
      showToast(e.message === 'STILL_ACTIVE' ? t.limitUntilExpired : t.redeemLimitReached, true);
    } else if (e.message === 'HOLD_LIMIT_REACHED') {
      showToast(t.redeemHoldLimitReached(item.maxHold), true);
    } else if (e.message === 'MONTHLY_LIMIT_REACHED') {
      showToast(t.redeemMonthlyLimitReached, true);
    } else if (e.message === 'REQUIREMENT_NOT_MET') {
      showToast(t.redeemRequirementNotMet, true);
    } else {
      console.error('[upoint] redeem failed', e);
      showToast(t.redeemFail, true);
    }
  }
}

// ===== トースト通知 =====
let toastTimer = null;
function showToast(text, isError) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('toast-error', !!isError);
  el.style.display = 'block';
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = 'none'; }, 3200);
}

// ===== UP宝くじ(2026-11-17。サーバー側は 24_AccountCenter/functions/lottery.js) =====
// 1口10UP(8UPが賞金に)・1人1回200口まで・何回でも分けて買える。抽選は毎月1日と16日、21時締め切り・22時発表。
// 結果は 14_GenshinOmikuji のフィードの「宝くじ」タブで見る。
// 読み取りはタブを開いた時だけ(回のドキュメント1件+自分の口数1件)。
const LOTTERY_PUBLIC = true;         // false の間は管理者だけに見える(試しの期間)。公開する時に true にする
const LOTTERY_PRICE = 10, LOTTERY_POOL_PER = 8, LOTTERY_CAP = 200, LOTTERY_MIN_DRAWS = 5;
const isLotteryVisible = () => LOTTERY_PUBLIC || myRole === 'admin';
const LOT = {
  ja: {
    when: (c, r) => `${c} 締め切り・${r} 結果発表（結果はおみくじの「宝くじ」タブ）`,
    pool: '賞金の合計', first: '1等の賞金', tickets: '全体の口数', myTickets: '購入口数', people: '参加者',
    note: '（開いた時点の数字です）',
    carriedIn: '前の回からの持ち越し（口数・賞金）を含みます',
    minPeople: '参加者が8人以下の回は抽選せず、口数と賞金をそのまま次の回へ持ち越します。', mine: 'あなたの口数', chance: '1等に当たる確率の目安',
    prizes: '1等 1人：賞金の60%＋2,000UP＋願いの結晶2個 ／ 2等 2人：15%＋1,000UPずつ＋結晶1個 ／ 3等 5人：2%＋500UPずつ。当たるのは1人1つまで。',
    rule: `1口${LOTTERY_PRICE}UP（${LOTTERY_POOL_PER}UPが賞金に）。1人${LOTTERY_CAP}口まで、何回でも分けて買えます。`,
    buy: (n) => `${n}口買う（${n * LOTTERY_PRICE}UP）`, closed: '販売は締め切りました。結果発表をお待ちください。',
    confirm: (n) => `UP宝くじを${n}口（${n * LOTTERY_PRICE}UP）買いますか？\n買ったあとの払い戻しはできません。`,
    done: (n, total) => `${n}口買いました（この回の合計 ${total}口）`,
    errPoints: 'UPが足りません', errCap: `1人${LOTTERY_CAP}口までです`, errClosed: '販売は締め切りました',
    errCond: `おみくじを${LOTTERY_MIN_DRAWS}回以上引くと買えるようになります`, errAdmin: '管理者は買えません', errFail: '買えませんでした。もう一度お試しください',
    firstLabel: '1等の賞金（1人）', firstHint: '＋ 願いの結晶 2個', secondLabel: '2等（1人あたり）', secondHint: '＋ 結晶 1個',
    thirdLabel: '3等（5人・1人あたり）', thirdHint: '賞金の2%＋500UPずつ',
    loading: '読み込み中…', noDraw: '次の回の準備中です。少し待ってから開き直してください。', test: '試しの期間（管理者だけに表示中）',
  },
  en: {
    when: (c, r) => `Sales close ${c} JST, results ${r} (see the Lottery tab on Omikuji)`,
    pool: 'Total prize', first: '1st prize', tickets: 'Tickets sold', myTickets: 'Your tickets', people: 'Players',
    note: '(as of when you opened this tab)',
    carriedIn: 'Includes tickets and prize carried over from the previous round',
    minPeople: 'If 8 or fewer people join, the draw is carried over to the next round with all tickets and the prize.', mine: 'Your tickets', chance: 'Chance of 1st prize',
    prizes: '1st (1): 60% + 2,000 UP + 2 Wish Crystals / 2nd (2): 15% + 1,000 UP each + 1 crystal / 3rd (5): 2% + 500 UP each. One prize per person.',
    rule: `${LOTTERY_PRICE} UP per ticket (${LOTTERY_POOL_PER} UP goes to the prize). Up to ${LOTTERY_CAP} tickets per person.`,
    buy: (n) => `Buy ${n} (${n * LOTTERY_PRICE} UP)`, closed: 'Sales are closed. Please wait for the results.',
    confirm: (n) => `Buy ${n} UP Lottery ticket(s) for ${n * LOTTERY_PRICE} UP?\nNo refunds.`,
    done: (n, total) => `Bought ${n} ticket(s) (total ${total} this round)`,
    errPoints: 'Not enough UP', errCap: `Up to ${LOTTERY_CAP} tickets per person`, errClosed: 'Sales are closed',
    errCond: `Draw Omikuji ${LOTTERY_MIN_DRAWS} times to unlock`, errAdmin: 'Admins cannot buy', errFail: 'Purchase failed. Please try again',
    firstLabel: '1st prize (1 winner)', firstHint: '+ 2 Wish Crystals', secondLabel: '2nd prize (each)', secondHint: '+ 1 crystal',
    thirdLabel: '3rd prize (5 winners, each)', thirdHint: '2% of the pool + 500 UP each',
    loading: 'Loading…', noDraw: 'The next round is being prepared. Please reopen in a little while.', test: 'Test period (visible to admins only)',
  },
};
const lt = () => LOT[currentLang()] || LOT.ja;

// サーバー(lottery.js)と同じ決め方: 結果発表(22時)がまだ来ていない一番近い1日か16日
// 試しの期間(2026-11-17。ukoLotteryConfig/main の testUntil・testIntervalMin)なら、その間隔の回(名前は T+発表時刻、締め切りは5分前)
function lotteryTestSlot(nowMs, cfg, back = 0) {
  const until = cfg && cfg.testUntil && cfg.testUntil.toMillis ? cfg.testUntil.toMillis() : 0;
  if (!(until > nowMs && cfg.testIntervalMin > 0)) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const iv = cfg.testIntervalMin * 60e3;
  const res = Math.floor(nowMs / iv) * iv + iv - back * iv;
  const j = new Date(res + 9 * 3600e3);
  const id = `T${j.getUTCFullYear()}${pad(j.getUTCMonth() + 1)}${pad(j.getUTCDate())}-${pad(j.getUTCHours())}${pad(j.getUTCMinutes())}`;
  return { drawId: id, id, closeMs: res - 5 * 60e3, resultMs: res };
}
// 日時の表示(日本時間 M/D HH:MM)
function lotteryFmt(ms) {
  const j = new Date(ms + 9 * 3600e3);
  return `${j.getUTCMonth() + 1}/${j.getUTCDate()} ${String(j.getUTCHours()).padStart(2, '0')}:${String(j.getUTCMinutes()).padStart(2, '0')}`;
}
function lotteryCurrentDraw(nowMs = Date.now(), cfg = lotteryCfg) {
  const ts = lotteryTestSlot(nowMs, cfg);
  if (ts) return ts;
  const pad = (n) => String(n).padStart(2, '0');
  const j = new Date(nowMs + 9 * 3600e3);
  let y = j.getUTCFullYear(), m = j.getUTCMonth() + 1;
  for (let k = 0; k < 3; k++) {
    for (const day of [1, 16]) {
      const res = Date.UTC(y, m - 1, day, 22 - 9);
      if (res > nowMs) return { drawId: `${y}-${pad(m)}-${pad(day)}`, closeMs: res - 3600e3, resultMs: res };
    }
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
  return null;
}

// カウントダウン(2026-11-17)。「締め切りまで 残り08日 10:25:10（11/16 21:00）」の形。端末の時計で1秒ごとに書き換えるだけ(読み書きなし)
// 回のタイトル(2026-11-17)。本番は 2026-12-01 を第1回として1日・16日ごとに数える。試しの回は「試し HH:MM の回」
function lotteryRoundTitle(drawId, en) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(drawId || '');
  if (m) {
    const n = (Number(m[1]) - 2026) * 24 + (Number(m[2]) - 12) * 2 + (Number(m[3]) === 16 ? 1 : 0) + 1;
    return en ? `UP Lottery #${n}` : `第${n}回UP宝くじ`;
  }
  const t = /-(\d{2})(\d{2})$/.exec(drawId || '');
  return en ? `UP Lottery (test ${t ? `${t[1]}:${t[2]}` : ''})` : `UP宝くじ（試し ${t ? `${t[1]}:${t[2]}` : ''}の回）`;
}
let lotteryCdTimer = null;
function lotteryCountdown(el, closeMs, resultMs, en) {
  if (lotteryCdTimer) clearInterval(lotteryCdTimer);
  const p2 = (n) => String(n).padStart(2, '0');
  const tick = () => {
    if (!el.isConnected) { clearInterval(lotteryCdTimer); lotteryCdTimer = null; return; }
    const now = Date.now();
    // 2026-11-17: 「購入締め切りまで」と「結果発表まで」を2行に分けて、どちらの時刻か分かるように
    const left = (target) => {
      let sec = Math.max(0, Math.floor((target - now) / 1000));
      const d = Math.floor(sec / 86400); sec -= d * 86400;
      const h = Math.floor(sec / 3600); sec -= h * 3600;
      const m = Math.floor(sec / 60); sec -= m * 60;
      return `${en ? '' : '残り'}${p2(d)}${en ? 'd' : '日'} ${p2(h)}:${p2(m)}:${p2(sec)}（${lotteryFmt(target)}）`;
    };
    const line1 = now < closeMs ? `${en ? 'Sales close in' : '購入締め切りまで'} ${left(closeMs)}` : (en ? 'Sales closed' : '購入は締め切りました');
    const line2 = now < resultMs ? `${en ? 'Results in' : '結果発表まで'} ${left(resultMs)}` : (en ? 'Results coming soon! Check “Everyone’s results”.' : 'まもなく発表！「みんなの結果」をチェック');
    el.innerHTML = `<span class="lottery-cd-close">${line1}</span><span class="lottery-cd-result">${line2}</span>`;
  };
  tick();
  lotteryCdTimer = setInterval(tick, 1000);
}
let lotteryCfg = {};
const lotteryState = { draw: null, mine: 0, qty: 10, busy: false, live: null };

// 今の口数と参加者を、その場で数える(合計を数える集計なので、読み取りは参加者1,000人ごとに1回分)。
// 1時間ごとの集計(ukoLottery の totalTickets)を待たずに、開いた時点・買った直後の数字を出すため(2026-11-17)
async function lotteryLiveCount(drawId) {
  try {
    const snap = await getAggregateFromServer(query(collection(db, 'ukoLotteryEntries'), where('drawId', '==', drawId)),
      { total: sum('count'), n: count() });
    return { total: snap.data().total || 0, n: snap.data().n || 0 };
  } catch (e) {
    console.error('[upoint] lottery count failed', e);
    return null;
  }
}

async function loadLottery() {
  const box = document.getElementById('lottery-panel');
  if (!box || !isLotteryVisible()) return;
  box.innerHTML = `<p class="lottery-muted">${lt().loading}</p>`;
  try {
    const cs = await getDoc(doc(db, 'ukoLotteryConfig', 'main'));
    lotteryCfg = cs.exists() ? cs.data() : {};
  } catch (e) { lotteryCfg = {}; }
  const cd = lotteryCurrentDraw();
  try {
    const [ds, es, live] = await Promise.all([
      getDoc(doc(db, 'ukoLottery', cd.drawId)),
      getDoc(doc(db, 'ukoLotteryEntries', `${cd.drawId}_${getUserId()}`)),
      lotteryLiveCount(cd.drawId),
    ]);
    lotteryState.live = live;
    lotteryState.draw = ds.exists() ? { id: ds.id, ...ds.data() } : null;
    lotteryState.mine = es.exists() ? (es.data().count || 0) : 0;
  } catch (e) {
    console.error('[upoint] lottery load failed', e);
  }
  renderLottery();
}

function renderLottery() {
  const box = document.getElementById('lottery-panel');
  if (!box) return;
  const t = lt();
  const d = lotteryState.draw;
  const cd = lotteryCurrentDraw();
  if (!d) { box.innerHTML = `<p class="lottery-muted">${t.noDraw}</p>`; return; }
  // 受付中はその場で数えた口数から賞金を出す(数えられなかった時は1時間ごとの集計の値)
  const live = d.status === 'open' ? lotteryState.live : null;
  const total = Math.max(live ? live.total : (d.totalTickets || 0), lotteryState.mine);
  const people = live ? live.n : (d.participants || 0);
  const pool = d.status === 'open' ? (d.seed || 3000) + LOTTERY_POOL_PER * total : (d.pool || 0);
  const open = d.status === 'open' && Date.now() < (d.closeAt?.toMillis?.() || 0);
  const left = Math.max(0, LOTTERY_CAP - lotteryState.mine);
  const afford = Math.floor((latestUkoPoints || 0) / LOTTERY_PRICE);
  const maxQty = Math.max(0, Math.min(left, afford));
  lotteryState.qty = Math.min(Math.max(1, lotteryState.qty), Math.max(1, maxQty));
  // 2026-12-04: 前回1等の人はサーバーで1等の抽選から外すが、画面には出さない(ユーザーの希望。本人にも普通の確率を見せる)
  const chance = total > 0 && lotteryState.mine > 0 ? `${(lotteryState.mine / total * 100).toFixed(1)}%` : '–';
  // 2026-11-19: 割合に、運営の上乗せ(1等+2000・2等+1000・3等+500)を足す。サーバー(lottery.js の TIERS)と同じ
  const p1 = Math.floor(pool * 0.60) + 2000, p2 = Math.floor(pool * 0.15) + 1000, p3 = Math.floor(pool * 0.02) + 500;
  // 2026-11-17: 買う所を上に。賞金は1等を大きく(balance-sectionと同じ見せ方)、その下に2等を2つ横並び、さらに下に3等
  box.innerHTML = `
    ${LOTTERY_PUBLIC ? '' : `<p class="lottery-test">${t.test}</p>`}
    <div class="lottery-hero">
      <p class="lottery-title">${lotteryRoundTitle(cd.drawId, currentLang() === 'en')}</p>
      <p class="lottery-countdown" id="lottery-cd"></p>
    </div>
    <div class="lottery-buy-box">
      <p class="lottery-mine">${t.mine}: <b>${lotteryState.mine}</b> / ${LOTTERY_CAP}</p>
      <p class="lottery-mine">${t.chance}: <b>${chance}</b></p>
      <p class="lottery-rule">${t.rule}</p>
      <p class="lottery-rule">${t.prizes}</p>
      <p class="lottery-rule">${t.minPeople}</p>
      ${open ? `<div class="lottery-buy">
        <div class="lottery-steps">
          <button type="button" class="lottery-step" data-d="-10">−10</button>
          <button type="button" class="lottery-step" data-d="-1">−1</button>
          <span class="lottery-qty">${maxQty ? lotteryState.qty : 0}</span>
          <button type="button" class="lottery-step" data-d="1">+1</button>
          <button type="button" class="lottery-step" data-d="10">+10</button>
        </div>
        <button type="button" class="lottery-buy-btn" id="lottery-buy-btn" ${maxQty && !lotteryState.busy ? '' : 'disabled'}>${t.buy(maxQty ? lotteryState.qty : 0)}</button>
      </div>` : `<p class="lottery-muted">${t.closed}</p>`}
    </div>
    <section class="balance-section lottery-first">
      <p class="balance-label">${t.firstLabel}</p>
      <p class="balance-value">${p1.toLocaleString()}<span class="balance-unit">UP</span></p>
      <p class="balance-hint">${t.firstHint}</p>
    </section>
    <div class="lottery-second">
      ${[0, 1].map(() => `<div class="lottery-prize"><small>${t.secondLabel}</small><b>${p2.toLocaleString()}<span>UP</span></b><em>${t.secondHint}</em></div>`).join('')}
    </div>
    <div class="lottery-prize lottery-third"><small>${t.thirdLabel}</small><b>${p3.toLocaleString()}<span>UP</span></b><em>${t.thirdHint}</em></div>
    <div class="lottery-stats">
      <div><small>${t.pool}</small><b>${pool.toLocaleString()}<span>UP</span></b></div>
      <div><small>${t.tickets}</small><b>${total.toLocaleString()}</b></div>
      <div><small>${t.myTickets}</small><b>${lotteryState.mine.toLocaleString()}</b></div>
      <div><small>${t.people}</small><b>${people.toLocaleString()}</b></div>
    </div>
    ${d.carriedFrom ? `<p class="lottery-muted">${t.carriedIn}</p>` : ''}
    <p class="lottery-muted">${t.note}</p>`;
  const cdEl = document.getElementById('lottery-cd');
  if (cdEl) lotteryCountdown(cdEl, cd.closeMs, cd.resultMs, currentLang() === 'en');
  box.querySelectorAll('.lottery-step').forEach((b) => b.addEventListener('click', () => {
    lotteryState.qty = Math.min(Math.max(1, lotteryState.qty + Number(b.dataset.d)), Math.max(1, maxQty));
    renderLottery();
  }));
  const bb = document.getElementById('lottery-buy-btn');
  if (bb) bb.addEventListener('click', () => buyLottery(lotteryState.qty));
}

async function buyLottery(qty) {
  const t = lt();
  const d = lotteryState.draw;
  if (!d || lotteryState.busy || qty < 1) return;
  if (!confirm(t.confirm(qty))) return;
  lotteryState.busy = true; renderLottery();
  const userId = getUserId();
  const userRef = doc(db, 'omikujiUsers', userId);
  const entryRef = doc(db, 'ukoLotteryEntries', `${d.id}_${userId}`);
  const drawRef = doc(db, 'ukoLottery', d.id);
  let newTotal = 0;
  try {
    await runTransaction(db, async (tx) => {
      const us = await tx.get(userRef);
      const es = await tx.get(entryRef);
      const ds = await tx.get(drawRef);
      if (!us.exists()) throw new Error('NO_USER_DOC');
      const dd = ds.exists() ? ds.data() : null;
      if (!dd || dd.status !== 'open' || Date.now() >= dd.closeAt.toMillis()) throw new Error('CLOSED');
      if (LOTTERY_PUBLIC && myRole === 'admin') throw new Error('ADMIN');
      const data = us.data();
      if ((data.achStats?.totalCount || 0) < LOTTERY_MIN_DRAWS && myRole !== 'admin') throw new Error('COND');
      const cost = qty * LOTTERY_PRICE;
      if ((data.ukoPoints || 0) < cost) throw new Error('POINTS');
      const had = es.exists() ? (es.data().count || 0) : 0;
      if (had + qty > LOTTERY_CAP) throw new Error('CAP');
      newTotal = had + qty;
      tx.update(userRef, { ukoPoints: increment(-cost) });
      tx.set(entryRef, { drawId: d.id, userId, name: data.name || '', count: newTotal, updatedAt: serverTimestamp() });
      tx.set(doc(collection(db, 'ukoPointsLog')), {
        userId, amount: -cost, type: 'lotteryBuy', meta: { drawId: d.id, qty, total: newTotal }, createdAt: serverTimestamp(),
      });
    });
    lotteryState.mine = newTotal;
    lotteryState.live = await lotteryLiveCount(d.id) || lotteryState.live;
    showToast(t.done(qty, newTotal));
  } catch (e) {
    const map = { POINTS: t.errPoints, CAP: t.errCap, CLOSED: t.errClosed, COND: t.errCond, ADMIN: t.errAdmin };
    if (!map[e.message]) console.error('[upoint] lottery buy failed', e);
    showToast(map[e.message] || t.errFail, true);
  } finally {
    lotteryState.busy = false;
    renderLottery();
  }
}

// ===== 初期化 =====
initLangSwitch();
initTabs();
startBalanceListener();
