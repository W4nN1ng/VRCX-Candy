import { reactive } from 'vue';
import { toast } from 'vue-sonner';
import { i18n } from '../plugins/i18n';

import {
    arraysMatch,
    computeUserPlatform,
    createDefaultUserRef,
    diffObjectProps,
    evictMapCache,
    extractFileId,
    findUserByDisplayName,
    getWorldName,
    isRealInstance,
    parseLocation,
    sanitizeUserJson,
    selfStatusChangeRow,
    getReadableProfileThemeColor
} from '../shared/utils';
import { getUserMemo } from './memoCoordinator';
import { avatarRequest, instanceRequest, queryRequest, userRequest } from '../api';
import { processBulk, request } from '../services/request';
import { AppDebug } from '../services/appConfig';
import { database } from '../services/database';
import { patchUserFromEvent } from '../queries';
import { watchState } from '../services/watchState';
import { useAutoStatusRulesStore } from '../stores/settings/autoStatusRules';
import { decideAutoStatus, decideFallbackStatus, shouldCaptureBaseline } from '../shared/utils/autoStatusRules';
import { AUTO_STATUS_MIN_WRITE_GAP_MS } from '../shared/constants/autoStatus';
import { applyAvatar, showAvatarDialog } from './avatarCoordinator';
import { applyFavorite } from './favoriteCoordinator';
import {
    runAvatarSwapFlow,
    runFirstLoginFlow,
    runHomeLocationSyncFlow,
    runPostApplySyncFlow
} from './userSessionCoordinator';
import { recordUserProfileChanges, runHandleUserUpdateFlow } from './userEventCoordinator';
import { runUpdateCurrentUserLocationFlow } from './locationCoordinator';
import { runUpdateFriendFlow } from './friendPresenceCoordinator';
import { userOnFriend } from './friendRelationshipCoordinator';
import { handleGroupRepresented } from './groupCoordinator';
import { useAppearanceSettingsStore } from '../stores/settings/appearance';
import { useAuthStore } from '../stores/auth';
import { useAvatarStore } from '../stores/avatar';
import { useFavoriteStore } from '../stores/favorite';
import { useFriendStore } from '../stores/friend';
import { useGameStore } from '../stores/game';
import { useGeneralSettingsStore } from '../stores/settings/general';
import { useInstanceStore } from '../stores/instance';
import { useLocationStore } from '../stores/location';
import { useModerationStore } from '../stores/moderation';
import { useNotificationStore } from '../stores/notification';
import { usePhotonStore } from '../stores/photon';
import { useSearchStore } from '../stores/search';
import { syncFriendSearchIndex } from './searchIndexCoordinator';
import { removeAvatarFromCache } from './avatarCoordinator';
import { useSharedFeedStore } from '../stores/sharedFeed';
import { useUiStore } from '../stores/ui';
import { useUserStore } from '../stores/user';

const getRobotUrl = () => `${AppDebug.endpointDomain}/file/file_0e8c4e32-7444-44ea-ade4-313c010d4bae/1/file`;

// What this session last wrote to feed_status for the logged-in user. Kept here rather
// than read back off currentUser.status, because applyUser only copies the light across
// and not the signature - without a memory of its own, a description-only change would
// look like it had never been recorded and would be written again on every refresh.
let lastRecordedSelfStatus = null;

/**
 * Keep a history of the user's own status light.
 *
 * The activity feed never contains the logged-in player, so feed_status holds almost no
 * rows for yourself and the status light page has nothing of yours to draw. This is
 * called from the two places where VRCX genuinely learns its own status: a write it made
 * itself, and a user object that came back containing itself.
 *
 * @param {string} userId
 * @param {{ status?: string; statusDescription?: string } | null} before - What was believed just before
 * @param {object | null} after - What was just learned
 */
function recordSelfStatusChange(userId, before, after) {
    const row = selfStatusChangeRow({
        userId,
        displayName: after?.displayName ?? '',
        before: lastRecordedSelfStatus ?? before,
        after,
        at: new Date().toJSON()
    });
    if (!row) {
        return;
    }
    lastRecordedSelfStatus = { status: row.status, statusDescription: row.statusDescription };
    database.addStatusToDatabase(row);
}

/**
 * @param {import('@/types/vrcx').Json<import('vrchat').PublicProfile> & { $lastFetch?: number }} json
 * @returns {import('@/types/vrcx').Json<import('vrchat').PublicProfile> & { $lastFetch?: number }}
 */
export function applyPublicProfile(json) {
    const { cachedProfiles } = useUserStore();
    let ref = cachedProfiles.get(json.id);
    if (typeof ref === 'undefined') {
        ref = reactive({ ...json });
        cachedProfiles.set(json.id, ref);
    } else {
        for (const prop in json) {
            if (typeof json[prop] !== 'undefined') {
                ref[prop] = json[prop];
            }
        }
    }
    // this is dumb
    if (
        ref.hasVrcPlus &&
        ref.badges &&
        ref.badges.every((x) => x.badgeId !== 'bdg_754f9935-0f97-49d8-b857-95afb9b673fa')
    ) {
        ref.badges.unshift({
            badgeId: 'bdg_754f9935-0f97-49d8-b857-95afb9b673fa',
            badgeName: 'Supporter',
            badgeDescription: 'Supports VRChat through VRC+',
            badgeImageUrl: 'https://assets.vrchat.com/badges/fa/bdgai_583f6b13-91ab-4e1b-974e-ab91600b06cb.png',
            hidden: true,
            showcased: false
        });
    }
    recordUserProfileChanges(ref);
    return ref;
}

const PROFILE_REFRESH_INTERVAL = 7 * 24 * 60 * 60 * 1000;
const pendingProfileRefresh = new Set();

async function refreshStaleUserProfile(userId) {
    if (pendingProfileRefresh.has(userId)) {
        return;
    }
    pendingProfileRefresh.add(userId);
    try {
        const existing = await database.getUserProfile(userId);
        if (existing && Date.now() - Date.parse(existing.updatedAt) < PROFILE_REFRESH_INTERVAL) {
            return;
        }
        await userRequest.getPublicProfile({ userId });
    } catch (err) {
        console.error('Failed to refresh public profile', err);
    } finally {
        pendingProfileRefresh.delete(userId);
    }
}

/**
 * @param {import('@/types/vrcx').Json<import('vrchat').User>} json
 * @returns {import('@/types/vrcx').VrcxUser}
 */
export function applyUser(json) {
    const userStore = useUserStore();
    const appearanceSettingsStore = useAppearanceSettingsStore();
    const friendStore = useFriendStore();
    const locationStore = useLocationStore();
    const instanceStore = useInstanceStore();
    const moderationStore = useModerationStore();
    const photonStore = usePhotonStore();

    const {
        currentUser,
        cachedUsers,
        currentTravelers,
        customUserTags,
        rebuildCachedUserDisplayNameIndex,
        setCachedUser,
        state,
        userDialog
    } = userStore;

    let ref = cachedUsers.get(json.id);
    let previousDisplayName;
    let hasPropChanged = false;
    let changedProps = {};
    sanitizeUserJson(json, getRobotUrl());
    if (typeof ref === 'undefined') {
        ref = reactive(createDefaultUserRef(json));
        if (locationStore.lastLocation.playerList.has(json.id)) {
            const player = locationStore.lastLocation.playerList.get(json.id);
            ref.$location_at = player.joinTime;
            ref.$online_for = player.joinTime;
        }
        if (ref.isFriend || ref.id === currentUser.id) {
            let newCount = state.instancePlayerCount.get(ref.location);
            if (typeof newCount === 'undefined') {
                newCount = 0;
            }
            newCount++;
            state.instancePlayerCount.set(ref.location, newCount);
        }
        const tag = customUserTags.get(json.id);
        if (tag) {
            ref.$customTag = tag.tag;
            ref.$customTagColour = tag.colour;
        } else if (ref.$customTag) {
            ref.$customTag = '';
            ref.$customTagColour = '';
        }
        const { deletedCount } = evictMapCache(
            cachedUsers,
            friendStore.friends.size + 300,
            (_value, key) => friendStore.friends.has(key),
            { logLabel: 'User cache cleanup' }
        );
        if (deletedCount > 0) {
            setCachedUser(ref, '', { skipIndex: true });
            rebuildCachedUserDisplayNameIndex();
        } else {
            setCachedUser(ref);
        }
        getUserMemo(ref.id);
        runUpdateFriendFlow(ref.id);
    } else {
        if (json.state !== 'online') {
            runUpdateFriendFlow(ref.id, json.state);
        }
        previousDisplayName = ref.displayName;
        const { hasPropChanged: _hasPropChanged, changedProps: _changedProps } = diffObjectProps(
            ref,
            json,
            arraysMatch
        );
        for (const prop in json) {
            if (typeof json[prop] !== 'undefined') {
                ref[prop] = json[prop];
            }
        }
        setCachedUser(ref, previousDisplayName);
        hasPropChanged = _hasPropChanged;
        changedProps = _changedProps;
    }
    ref.$moderations = moderationStore.getUserModerations(ref.id);
    ref.$isVRCPlus = ref.tags.includes('system_supporter');
    appearanceSettingsStore.applyUserTrustLevel(ref);
    userStore.applyUserLanguage(ref);
    ref.$platform = computeUserPlatform(ref.platform, ref.last_platform);
    // traveling
    if (ref.location === 'traveling') {
        ref.$location = parseLocation(ref.travelingToLocation);
        if (!currentTravelers.has(ref.id) && ref.travelingToLocation) {
            const travelRef = reactive({
                created_at: new Date().toJSON(),
                ...ref
            });
            currentTravelers.set(ref.id, travelRef);
            onPlayerTraveling(travelRef);
        }
    } else {
        ref.$location = parseLocation(ref.location);
        currentTravelers.delete(ref.id);
    }
    if (!instanceStore.cachedInstances.has(ref.$location.tag) && isRealInstance(ref.location)) {
        instanceRequest.getInstance({
            worldId: ref.$location.worldId,
            instanceId: ref.$location.instanceId
        });
    }
    const friendCtx = friendStore.friends.get(ref.id);
    if (friendCtx) {
        friendCtx.ref = ref;
        friendCtx.name = ref.displayName;
        syncFriendSearchIndex(friendCtx);
        friendStore.reindexSortedFriend(friendCtx);
    }
    if (ref.id === currentUser.id) {
        if (ref.status) {
            // A light VRCX did not put there - changed in the VR menu, on the website,
            // or from the other device. Recorded before the store is updated, because
            // after it there is no "previous" left to write.
            recordSelfStatusChange(currentUser.id, currentUser, ref);
            currentUser.status = ref.status;
        }
        runUpdateCurrentUserLocationFlow();
    }
    // add user ref to playerList, friendList, photonLobby, photonLobbyCurrent
    const playerListRef = locationStore.lastLocation.playerList.get(ref.id);
    if (playerListRef) {
        if (!locationStore.lastLocation.friendList.has(ref.id) && friendStore.friends.has(ref.id)) {
            const userMap = {
                displayName: ref.displayName,
                userId: ref.id,
                joinTime: playerListRef.joinTime
            };
            locationStore.lastLocation.friendList.set(ref.id, userMap);
        }
        if (locationStore.lastLocation.friendList.has(ref.id) && !friendStore.friends.has(ref.id)) {
            locationStore.lastLocation.friendList.delete(ref.id);
        }
        photonStore.photonLobby.forEach((ref1, id) => {
            if (typeof ref1 !== 'undefined' && ref1.displayName === ref.displayName && ref1 !== ref) {
                photonStore.photonLobby.set(id, ref);
                if (photonStore.photonLobbyCurrent.has(id)) {
                    photonStore.photonLobbyCurrent.set(id, ref);
                }
            }
        });
        instanceStore.getCurrentInstanceUserList();
    }
    if (ref.state === 'online') {
        runUpdateFriendFlow(ref.id, ref.state);
    }
    applyFavorite('friend', ref.id);
    userOnFriend(ref);
    const D = userDialog;
    if (D.visible && D.id === ref.id) {
        D.ref = ref;
        D.note = String(ref.note || '');
        D.incomingRequest = false;
        D.outgoingRequest = false;
        if (D.ref.friendRequestStatus === 'incoming') {
            D.incomingRequest = true;
        } else if (D.ref.friendRequestStatus === 'outgoing') {
            D.outgoingRequest = true;
        }
    }
    if (hasPropChanged) {
        if (changedProps.location && changedProps.location[0] !== 'traveling') {
            if (playerListRef) {
                ref.$location_at = playerListRef.joinTime;
            } else {
                const ts = Date.now();
                changedProps.location.push(ts - ref.$location_at);
                ref.$location_at = ts;
            }
        }
        handleUserUpdate(ref, changedProps);
        if (AppDebug.debugUserDiff) {
            delete changedProps.last_login;
            delete changedProps.last_activity;
            if (Object.keys(changedProps).length !== 0) {
                console.log('>', ref.displayName, changedProps);
            }
        }
    }
    patchUserFromEvent(ref);
    return ref;
}

/**
 * @param {string} userId
 */
export function showUserDialog(userId) {
    if (!userId || typeof userId !== 'string' || userId === 'usr_00000000-0000-0000-0000-000000000000') {
        return;
    }
    const userStore = useUserStore();
    const uiStore = useUiStore();
    const friendStore = useFriendStore();
    const moderationStore = useModerationStore();
    const favoriteStore = useFavoriteStore();
    const locationStore = useLocationStore();
    const appearanceSettingsStore = useAppearanceSettingsStore();
    const t = i18n.global.t;

    const { currentUser, userDialog, showUserDialogHistory } = userStore;

    const isMainDialogOpen = uiStore.openDialog({
        type: 'user',
        id: userId
    });
    const D = userDialog;
    D.visible = true;
    if (isMainDialogOpen && D.id === userId) {
        uiStore.setDialogCrumbLabel('user', D.id, D.ref?.displayName || D.id);
        userStore.applyUserDialogLocation(true);
        return;
    }
    D.id = userId;
    D.ref = {};
    D.publicProfileRef = {};
    D.memo = '';
    D.note = '';
    D.bioHistory = [];
    D.bioHistoryLoaded = false;
    getUserMemo(userId).then((memo) => {
        if (memo.userId === userId) {
            D.memo = memo.memo;
        }
    });

    D.loading = true;
    D.avatars = [];
    D.worlds = [];
    D.instance = {
        id: '',
        tag: '',
        $location: {},
        friendCount: 0,
        users: [],
        shortName: '',
        ref: {}
    };
    D.isRepresentedGroupLoading = true;
    D.representedGroup = {
        bannerId: '',
        bannerUrl: '',
        description: '',
        discriminator: '',
        groupId: '',
        id: '',
        iconUrl: '',
        isRepresenting: false,
        memberCount: 0,
        memberVisibility: '',
        name: '',
        ownerId: '',
        privacy: '',
        shortCode: '',
        $thumbnailUrl: '',
        $memberId: ''
    };
    D.lastSeen = '';
    D.joinCount = 0;
    D.timeSpent = 0;
    D.avatarModeration = 0;
    D.isHideAvatar = false;
    D.isShowAvatar = false;
    D.previousDisplayNames = [];
    D.dateFriended = '';
    D.unFriended = false;
    D.dateFriendedInfo = [];
    D.mutualFriendCount = 0;
    D.mutualGroupCount = 0;
    D.theme = {
        iconColor: 'var(--muted-foreground)',
        buttonColor: 'var(--primary)',
        subtextColor: 'var(--muted-foreground)'
    };
    if (userId === currentUser.id) {
        getWorldName(currentUser.homeLocation).then((worldName) => {
            D.$homeLocationName = worldName;
        });
    }
    updateUserDialogProfile();
    AppApi.SendIpc('ShowUserDialog', userId);
    queryRequest
        .fetch('user', {
            userId
        })
        .catch((err) => {
            D.loading = false;
            D.id = null;
            D.visible = false;
            uiStore.jumpBackDialogCrumb();
            toast.error(t('message.user.load_failed'));
            throw err;
        })
        .then((args) => {
            if (args.ref.id === D.id) {
                D.loading = false;

                D.ref = args.ref;
                uiStore.setDialogCrumbLabel('user', D.id, D.ref?.displayName || D.id);
                D.friend = friendStore.friends.get(D.id);
                D.isFriend = Boolean(D.friend);
                D.note = String(D.ref.note || '');
                D.incomingRequest = false;
                D.outgoingRequest = false;
                D.isBlock = false;
                D.isMute = false;
                D.isInteractOff = false;
                D.isMuteChat = false;
                for (const ref of moderationStore.cachedPlayerModerations.values()) {
                    if (ref.targetUserId === D.id && ref.sourceUserId === currentUser.id) {
                        if (ref.type === 'block') {
                            D.isBlock = true;
                        } else if (ref.type === 'mute') {
                            D.isMute = true;
                        } else if (ref.type === 'interactOff') {
                            D.isInteractOff = true;
                        } else if (ref.type === 'muteChat') {
                            D.isMuteChat = true;
                        }
                    }
                }
                D.isFavorite =
                    favoriteStore.getCachedFavoritesByObjectId(D.id) || favoriteStore.isInAnyLocalFriendGroup(D.id);
                if (D.ref.friendRequestStatus === 'incoming') {
                    D.incomingRequest = true;
                } else if (D.ref.friendRequestStatus === 'outgoing') {
                    D.outgoingRequest = true;
                }
                let inCurrentWorld = false;
                if (locationStore.lastLocation.playerList.has(D.ref.id)) {
                    inCurrentWorld = true;
                }
                if (userId !== currentUser.id && watchState.isFriendsLoaded) {
                    database.getUserStats(D.ref, inCurrentWorld).then(async (ref1) => {
                        if (ref1.userId === D.id) {
                            D.lastSeen = ref1.lastSeen;
                            D.joinCount = ref1.joinCount;
                            D.timeSpent = ref1.timeSpent;
                        }
                        const displayNameMap = ref1.previousDisplayNames;
                        const userNotifications = await database.getFriendLogHistoryForUserId(D.id, [
                            'DisplayName',
                            'Friend',
                            'Unfriend'
                        ]);
                        const dateFriendedInfo = [];
                        for (const notification of userNotifications) {
                            if (notification.userId !== D.id) {
                                continue;
                            }
                            if (notification.type === 'DisplayName') {
                                displayNameMap.set(notification.previousDisplayName, notification.created_at);
                            }
                            if (
                                notification.type === 'Friend' ||
                                (notification.type === 'Unfriend' && !appearanceSettingsStore.hideUnfriends)
                            ) {
                                dateFriendedInfo.unshift(notification);
                            }
                        }
                        D.dateFriendedInfo = dateFriendedInfo;
                        if (dateFriendedInfo.length > 0) {
                            const latestFriendedInfo = dateFriendedInfo[0];
                            D.unFriended = latestFriendedInfo.type === 'Unfriend';
                            D.dateFriended = latestFriendedInfo.created_at;
                        }
                        displayNameMap.forEach((updated_at, displayName) => {
                            D.previousDisplayNames.push({
                                displayName,
                                updated_at
                            });
                        });
                    });
                    AppApi.GetVRChatUserModeration(currentUser.id, userId).then((result) => {
                        D.avatarModeration = result;
                        if (result === 4) {
                            D.isHideAvatar = true;
                        } else if (result === 5) {
                            D.isShowAvatar = true;
                        }
                    });
                    if (!currentUser.hasSharedConnectionsOptOut) {
                        try {
                            queryRequest.fetch('mutualCounts', { userId }).then((args) => {
                                if (args.params.userId === D.id) {
                                    D.mutualFriendCount = args.json.friends;
                                    D.mutualGroupCount = args.json.groups;
                                }
                            });
                        } catch (error) {
                            console.error(error);
                        }
                    }
                } else {
                    D.previousDisplayNames = currentUser.pastDisplayNames;
                    database.getUserStats(D.ref, inCurrentWorld).then((ref1) => {
                        if (ref1.userId === D.id) {
                            D.lastSeen = ref1.lastSeen;
                            D.joinCount = ref1.joinCount;
                            D.timeSpent = ref1.timeSpent;
                        }
                    });
                }
                queryRequest.fetch('representedGroup', { userId }).then((args1) => {
                    handleGroupRepresented(args1);
                });
                D.visible = true;
                userStore.applyUserDialogLocation(true);
            }
        });
    showUserDialogHistory.delete(userId);
    showUserDialogHistory.add(userId);
}

export function updateUserDialogProfile() {
    const userStore = useUserStore();
    const D = userStore.userDialog;
    const appearanceSettingsStore = useAppearanceSettingsStore();
    D.publicProfileRef = userStore.cachedProfiles.get(D.id);
    userRequest
        .getPublicProfile({ userId: D.id })
        .then((args1) => {
            if (args1.params.userId !== D.id) {
                return;
            }
            D.publicProfileRef = args1.json;
            if (appearanceSettingsStore.displayVRCProfileThemes) {
                D.theme = {
                    iconColor: getReadableProfileThemeColor(
                        args1.json.themeIconColor,
                        'var(--muted-foreground)',
                        appearanceSettingsStore.isDarkMode
                    ),
                    buttonColor: getReadableProfileThemeColor(
                        args1.json.themeButtonColor,
                        'var(--primary)',
                        appearanceSettingsStore.isDarkMode
                    ),
                    subtextColor: getReadableProfileThemeColor(
                        args1.json.themeSubtextColor,
                        'var(--muted-foreground)',
                        appearanceSettingsStore.isDarkMode
                    )
                };
            }
        })
        .catch((err) => {
            console.error('Failed to fetch public profile', err);
            D.publicProfileRef = {};
        });
}

/**
 * @param {object} ref
 */
function onPlayerTraveling(ref) {
    const userStore = useUserStore();
    const gameStore = useGameStore();
    const locationStore = useLocationStore();
    const notificationStore = useNotificationStore();

    if (
        !gameStore.isGameRunning ||
        !locationStore.lastLocation.location ||
        locationStore.lastLocation.location !== ref.travelingToLocation ||
        ref.id === userStore.currentUser.id ||
        locationStore.lastLocation.playerList.has(ref.id)
    ) {
        return;
    }

    const onPlayerJoining = {
        created_at: new Date(ref.created_at).toJSON(),
        userId: ref.id,
        displayName: ref.displayName,
        type: 'OnPlayerJoining'
    };
    notificationStore.queueFeedNoty(onPlayerJoining);
}

/**
 * @param {object} ref
 * @param {object} props
 */
async function handleUserUpdate(ref, props) {
    refreshStaleUserProfile(ref.id);
    await runHandleUserUpdateFlow(ref, props);
}

/**
 * @param fileId
 */
export async function refreshUserDialogAvatars(fileId) {
    const userStore = useUserStore();
    const avatarStore = useAvatarStore();

    const D = userStore.userDialog;
    const userId = D.id;
    if (D.isAvatarsLoading) {
        return;
    }
    D.isAvatarsLoading = true;
    if (fileId) {
        D.loading = true;
    }
    const params = {
        n: 50,
        offset: 0,
        sort: 'updated',
        order: 'descending',
        releaseStatus: 'all',
        user: 'me'
    };
    for (const ref of avatarStore.cachedAvatars.values()) {
        if (ref.authorId === D.id) {
            removeAvatarFromCache(ref.id);
        }
    }
    const map = new Map();
    const licensedMap = new Map();
    await Promise.all([
        processBulk({
            fn: avatarRequest.getAvatars,
            N: -1,
            params,
            handle: (args) => {
                for (const json of args.json) {
                    const ref = applyAvatar(json);
                    map.set(ref.id, ref);
                }
            }
        }),
        processBulk({
            fn: avatarRequest.getLicensedAvatars,
            N: -1,
            params: { n: 100, offset: 0 },
            handle: (args) => {
                for (const json of args.json) {
                    const ref = applyAvatar(json);
                    licensedMap.set(ref.id, ref);
                }
            },
            done: (success) => {
                if (success && userId === D.id) {
                    userStore.sortUserDialogLicensedAvatars(Array.from(licensedMap.values()));
                }
            }
        })
    ]);
    const array = Array.from(map.values());
    if (userId === D.id) {
        userStore.sortUserDialogAvatars(array);
    }
    D.isAvatarsLoading = false;
    if (fileId) {
        D.loading = false;
        for (const ref of array) {
            if (extractFileId(ref.imageUrl) === fileId) {
                showAvatarDialog(ref.id);
                return;
            }
        }
        toast.error('Own avatar not found');
    }
}

/**
 * @param ref
 */
export async function lookupUser(ref) {
    const userStore = useUserStore();
    const searchStore = useSearchStore();

    let ctx;
    if (ref.userId) {
        showUserDialog(ref.userId);
        return;
    }
    if (!ref.displayName || ref.displayName.substring(0, 3) === 'ID:') {
        return;
    }
    const found = findUserByDisplayName(userStore.cachedUsers, ref.displayName, userStore.cachedUserIdsByDisplayName);
    if (found) {
        showUserDialog(found.id);
        return;
    }
    searchStore.setSearchText(ref.displayName);
    await searchStore.searchUserByDisplayName(ref.displayName);
    for (ctx of searchStore.searchUserResults) {
        if (ctx.displayName === ref.displayName) {
            searchStore.setSearchText('');
            searchStore.clearSearch();
            showUserDialog(ctx.id);
            return;
        }
    }
}

/**
 * @param {object} args
 */
export function handleConfig(args) {
    const authStore = useAuthStore();
    const userStore = useUserStore();

    const ref = {
        ...args.json
    };
    args.ref = ref;
    authStore.setCachedConfig(ref);
    if (typeof args.ref?.whiteListedAssetUrls !== 'object') {
        console.error('Invalid config whiteListedAssetUrls');
    }
    AppApi.PopulateImageHosts(JSON.stringify(args.ref.whiteListedAssetUrls));
    const languages = args.ref?.constants?.LANGUAGE?.SPOKEN_LANGUAGE_OPTIONS;
    if (!languages) {
        return;
    }
    userStore.setSubsetOfLanguages(languages);
}

/**
 * @param {import('@/types/vrcx').Json<import('vrchat').CurrentUser>} json
 * @returns {import('@/types/vrcx').VrcxCurrentUser}
 */
export function applyCurrentUser(json) {
    const userStore = useUserStore();
    const appearanceSettingsStore = useAppearanceSettingsStore();
    const authStore = useAuthStore();
    const gameStore = useGameStore();
    const locationStore = useLocationStore();

    authStore.setAttemptingAutoLogin(false);
    let ref = /** @type {import('@/types/vrcx').VrcxCurrentUser} */ (userStore.currentUser);
    runAvatarSwapFlow({
        json,
        ref,
        isLoggedIn: watchState.isLoggedIn
    });
    if (watchState.isLoggedIn) {
        // Snapshot before the copy below, which overwrites the old light in place.
        const beforeSelfStatus = { status: ref.status, statusDescription: ref.statusDescription };
        for (const prop in json) {
            if (typeof json[prop] !== 'undefined') {
                ref[prop] = json[prop];
            }
        }
        // Covers every status VRCX changed on the user's behalf: the automatic status
        // rules, the wrist/sidebar status presets, and the edit-profile dialog.
        recordSelfStatusChange(ref.id, beforeSelfStatus, ref);
    } else {
        ref = /** @type {import('@/types/vrcx').VrcxCurrentUser} */ ({
            acceptedPrivacyVersion: 0,
            acceptedTOSVersion: 0,
            accountDeletionDate: null,
            accountDeletionLog: null,
            accountStanding: '',
            activeFriends: [],
            ageVerificationStatus: '',
            ageVerified: false,
            allowAvatarCopying: false,
            appleDetails: {},
            appleId: '',
            badges: [],
            bannerColor: '',
            bannerType: 'none',
            bannerUrl: '',
            bio: '',
            bioLinks: [],
            completedTutorials: [],
            currentAvatar: '',
            currentAvatarImageUrl: '',
            currentAvatarTags: [],
            currentAvatarThumbnailImageUrl: '',
            date_joined: '',
            developerType: '',
            discordDetails: {
                global_name: '',
                id: ''
            },
            discordId: '',
            displayName: '',
            emailVerified: false,
            fallbackAvatar: '',
            friendGroupNames: [],
            friendKey: '',
            friends: [],
            googleDetails: {},
            googleId: '',
            hasAcceptedDiscordSocialSDKPerms: false,
            hasBirthday: false,
            hasDiscordFriendsOptOut: false,
            hasEmail: false,
            hasLoggedInFromClient: false,
            hasPendingEmail: false,
            hasSharedConnectionsOptOut: false,
            hideContentFilterSettings: false,
            homeLocation: '',
            id: '',
            isAdult: true,
            isBoopingEnabled: false,
            isEconomyCreator: false,
            isFriend: false,
            isTemporary: false,
            iconFrame: '',
            iconUrl: '',
            last_activity: '',
            last_login: '',
            last_mobile: null,
            last_platform: '',
            nameplateEffect: '',
            obfuscatedEmail: '',
            obfuscatedPendingEmail: '',
            oculusId: '',
            offlineFriends: [],
            onlineFriends: [],
            pastDisplayNames: [],
            picoId: '',
            platform_history: [],
            presence: {
                avatarThumbnail: '',
                currentAvatarTags: '',
                debugflag: '',
                displayName: '',
                groups: [],
                id: '',
                instance: '',
                instanceType: '',
                platform: '',
                profilePicOverride: '',
                status: '',
                travelingToInstance: '',
                travelingToWorld: '',
                userIcon: '',
                world: '',
                ...json.presence
            },
            profileEffect: '',
            profilePicOverride: '',
            profilePicOverrideThumbnail: '',
            pronouns: '',
            pronounsHistory: [],
            queuedInstance: '',
            receiveMobileInvitations: false,
            state: '',
            status: '',
            statusDescription: '',
            statusFirstTime: false,
            statusHistory: [],
            steamDetails: {},
            steamId: '',
            tags: [],
            temporaryExpiryDate: null,
            twitchDetails: {
                display_name: '',
                id: '',
                login: '',
                profile_image_url: ''
            },
            twitchId: '',
            twoFactorAuthEnabled: false,
            twoFactorAuthEnabledDate: null,
            unsubscribe: false,
            updated_at: '',
            userIcon: '',
            userLanguage: '',
            userLanguageCode: '',
            username: '',
            usesGeneratedPassword: false,
            viveId: '',
            // VRCX
            $online_for: null,
            $offline_for: null,
            $location_at: Date.now(),
            $travelingToTime: Date.now(),
            $previousAvatarSwapTime: null,
            $homeLocation: {},
            $isVRCPlus: false,
            $isModerator: false,
            $isTroll: false,
            $isProbableTroll: false,
            $trustLevel: 'Visitor',
            $trustClass: 'x-tag-untrusted',
            $userColour: '',
            $trustSortNum: 1,
            $languages: [],
            $locationTag: '',
            $travelingToLocation: '',
            ...json
        });
        runFirstLoginFlow(ref);
    }

    ref.$isVRCPlus = ref.tags.includes('system_supporter');
    appearanceSettingsStore.applyUserTrustLevel(ref);
    userStore.applyUserLanguage(ref);
    userStore.applyPresenceLocation(ref);
    runPostApplySyncFlow(ref);
    runHomeLocationSyncFlow(ref);

    // when isGameRunning use gameLog instead of API
    const $location = parseLocation(locationStore.lastLocation.location);
    const $travelingLocation = parseLocation(locationStore.lastLocationDestination);
    let location = locationStore.lastLocation.location;
    let instanceId = $location.instanceId;
    let worldId = $location.worldId;
    let travelingToLocation = locationStore.lastLocationDestination;
    let travelingToWorld = $travelingLocation.worldId;
    let travelingToInstance = $travelingLocation.instanceId;
    if (!gameStore.isGameRunning && json.presence) {
        if (isRealInstance(json.presence.world)) {
            location = `${json.presence.world}:${json.presence.instance}`;
        } else {
            location = json.presence.world;
        }
        if (isRealInstance(json.presence.travelingToWorld)) {
            travelingToLocation = `${json.presence.travelingToWorld}:${json.presence.travelingToInstance}`;
        } else {
            travelingToLocation = json.presence.travelingToWorld;
        }
        instanceId = json.presence.instance;
        worldId = json.presence.world;
        travelingToInstance = json.presence.travelingToInstance;
        travelingToWorld = json.presence.travelingToWorld;
    }
    const userRef = applyUser({
        ageVerificationStatus: json.ageVerificationStatus,
        ageVerified: json.ageVerified,
        allowAvatarCopying: json.allowAvatarCopying,
        bannerColor: json.bannerColor,
        bannerType: json.bannerType,
        bannerUrl: json.bannerUrl,
        date_joined: json.date_joined,
        developerType: json.developerType,
        discordId: json.discordId,
        displayName: json.displayName,
        friendKey: json.friendKey,
        iconFrame: json.iconFrame,
        iconUrl: json.iconUrl,
        id: json.id,
        isEconomyCreator: json.isEconomyCreator,
        isFriend: json.isFriend,
        last_activity: json.last_activity,
        last_login: json.last_login,
        last_mobile: json.last_mobile,
        last_platform: json.last_platform,
        nameplateEffect: json.nameplateEffect,
        platform: json.platform,
        profileEffect: json.profileEffect,
        pronouns: json.pronouns,
        state: json.state,
        status: json.status,
        statusDescription: json.statusDescription,
        tags: json.tags,
        location,
        instanceId,
        worldId,
        travelingToLocation,
        travelingToInstance,
        travelingToWorld
    });
    // set VRCX online/offline timers
    userRef.$online_for = userStore.currentUser.$online_for;
    userRef.$offline_for = userStore.currentUser.$offline_for;
    userRef.$active_for = null;
    userRef.$location_at = userStore.currentUser.$location_at;
    userRef.$travelingToTime = userStore.currentUser.$travelingToTime;
    if (json.presence?.platform) {
        userRef.platform = json.presence.platform;
    }

    return ref;
}

export function getCurrentUser() {
    const authStore = useAuthStore();
    return request('auth/user', {
        method: 'GET'
    }).then((json) => {
        const args = {
            json
        };
        authStore.handleCurrentUserUpdate(json);
        return args;
    });
}

/**
 * @param data
 */
export function addCustomTag(data) {
    const userStore = useUserStore();
    const sharedFeedStore = useSharedFeedStore();

    if (data.Tag) {
        userStore.customUserTags.set(data.UserId, {
            tag: data.Tag,
            colour: data.TagColour
        });
    } else {
        userStore.customUserTags.delete(data.UserId);
    }
    const feedUpdate = {
        userId: data.UserId,
        colour: data.TagColour
    };
    AppApi.ExecuteVrOverlayFunction('updateHudFeedTag', JSON.stringify(feedUpdate));
    const ref = userStore.cachedUsers.get(data.UserId);
    if (typeof ref !== 'undefined') {
        ref.$customTag = data.Tag;
        ref.$customTagColour = data.TagColour;
    }
    sharedFeedStore.addTag(data.UserId, data.TagColour);
}

/**
 * What the rule engine needs to know about right now, in plain data.
 *
 * Pulled apart from the stores here so the engine itself stays a pure function that
 * can be tested without a game, an API or a DOM.
 *
 * @param {object} locationStore
 * @param {object} friendStore
 * @returns {object} The context object autoStatusRules expects
 */
function buildAutoStatusContext(locationStore, friendStore) {
    const occupants = new Map();
    // The game log yields entries with no id when it only ever saw a display name and
    // could not resolve it, so a name index is kept alongside: without it a rule about
    // that person would quietly never fire.
    const occupantNames = new Map();
    for (const [userId, ref] of locationStore.lastLocation.playerList) {
        const displayName = ref?.displayName || '';
        if (userId) {
            occupants.set(userId, displayName);
        }
        if (displayName) {
            occupantNames.set(displayName, userId || '');
        }
    }

    const friendTags = new Map();
    for (const [userId, friend] of friendStore.friends) {
        const tag = friend?.$location?.tag;
        if (tag) {
            friendTags.set(userId, tag);
        }
    }

    return {
        myTag: locationStore.lastLocation.location,
        occupants,
        occupantNames,
        friendTags
    };
}

/**
 * Put the status back once no rule matches: leaving the friend's room, leaving the
 * world, or closing the game altogether.
 *
 * Lives in its own function because it is reached from two places - outside a room and
 * inside one with nothing matching - and both need the same write guard.
 *
 * @param {object} userStore
 * @param {object} autoStatusRulesStore
 */
function applyAutoStatusFallback(userStore, autoStatusRulesStore) {
    const current = userStore.currentUser;
    const fallback = autoStatusRulesStore.fallbackDescriptionEnabled
        ? { status: autoStatusRulesStore.fallbackStatus, description: autoStatusRulesStore.fallbackDescription }
        : { status: autoStatusRulesStore.fallbackStatus, description: null };

    const restore = decideFallbackStatus({
        decision: null,
        mode: autoStatusRulesStore.fallbackMode,
        baseline: autoStatusRulesStore.baseline,
        fallback,
        currentStatus: current.status
    });

    if (!restore || restore.status === current.status) {
        return;
    }

    if (!autoStatusRulesStore.claimWrite(AUTO_STATUS_MIN_WRITE_GAP_MS)) {
        return;
    }

    const params = { status: restore.status };
    if (restore.description) {
        params.statusDescription = restore.description;
    }

    userRequest
        .saveCurrentUser(params)
        .then(() => {
            autoStatusRulesStore.releaseWrite(true);
            // Back to normal, so there is nothing left to undo. Clearing it here is what
            // stops a stale record from dragging the status back weeks later.
            autoStatusRulesStore.clearBaseline();
            const text = `Status restored to ${restore.status}`;
            if (AppDebug.errorNoty) {
                toast.dismiss(AppDebug.errorNoty);
            }
            AppDebug.errorNoty = toast.info(text);
            console.log(text);
        })
        .catch((error) => {
            autoStatusRulesStore.releaseWrite(false);
            console.error('Failed to restore automatic status', error);
        });
}

export function updateAutoStateChange() {
    const userStore = useUserStore();
    const generalSettingsStore = useGeneralSettingsStore();
    const gameStore = useGameStore();
    const locationStore = useLocationStore();
    const favoriteStore = useFavoriteStore();
    const friendStore = useFriendStore();
    const autoStatusRulesStore = useAutoStatusRulesStore();

    const legacyEnabled = generalSettingsStore.autoStateChangeEnabled;
    const rulesEnabled = autoStatusRulesStore.rules.some((rule) => rule.enabled);
    const fallbackEnabled = autoStatusRulesStore.fallbackMode !== 'off';
    if (!legacyEnabled && !rulesEnabled && !fallbackEnabled) {
        return;
    }

    const locationTag = locationStore.lastLocation.location;
    // Traveling has no occupants yet, so a rule would read an empty room as "this
    // person is not here" and switch the status the wrong way.
    const inRoom = gameStore.isGameRunning && locationTag !== '' && locationTag !== 'traveling';

    // Out of the game entirely is not a reason to do nothing - it is precisely when the
    // status a rule set has to be put back. The engine used to bail out here, which left
    // people stuck on a red light after logging out.
    if (!inRoom) {
        applyAutoStatusFallback(userStore, autoStatusRulesStore);
        return;
    }

    // Only the old alone/company behaviour needs a populated room; a world rule is
    // about where I am, not who else logged in.
    if (legacyEnabled && !locationStore.lastLocation.playerList.size) {
        return;
    }

    const $location = parseLocation(locationStore.lastLocation.location);
    let instanceType = $location.accessType;
    if (instanceType === 'group') {
        if ($location.groupAccessType === 'members') {
            instanceType = 'groupOnly';
        } else if ($location.groupAccessType === 'plus') {
            instanceType = 'groupPlus';
        } else {
            instanceType = 'groupPublic';
        }
    }
    // The instance-type filter belongs to the old setting, so it gates that
    // candidate only. A rule the person wrote about a specific friend or world is
    // already specific enough; silently filtering it out here would make a rule look
    // broken rather than off.
    const legacyInstanceAllowed =
        generalSettingsStore.autoStateChangeInstanceTypes.length === 0 ||
        generalSettingsStore.autoStateChangeInstanceTypes.includes(instanceType);

    let withCompany = locationStore.lastLocation.playerList.size > 1;
    if (generalSettingsStore.autoStateChangeNoFriends) {
        const selectedGroups = generalSettingsStore.autoStateChangeGroups;
        if (selectedGroups.length > 0) {
            const groupFriendIds = new Set();
            for (const ref of favoriteStore.cachedFavorites.values()) {
                if (ref.type === 'friend' && selectedGroups.includes(ref.$groupKey)) {
                    groupFriendIds.add(ref.favoriteId);
                }
            }
            for (const selectedKey of selectedGroups) {
                if (selectedKey.startsWith('local:')) {
                    const groupName = selectedKey.slice(6);
                    const userIds = favoriteStore.localFriendFavorites[groupName];
                    if (userIds) {
                        for (let i = 0; i < userIds.length; ++i) {
                            groupFriendIds.add(userIds[i]);
                        }
                    }
                }
            }
            withCompany = false;
            for (const friendId of locationStore.lastLocation.friendList.keys()) {
                if (groupFriendIds.has(friendId)) {
                    withCompany = true;
                    break;
                }
            }
        } else {
            withCompany = locationStore.lastLocation.friendList.size >= 1;
        }
    }

    const currentStatus = userStore.currentUser.status;

    // The old alone/company behaviour is now just one more candidate. It is not
    // allowed to write on its own any more, because two independent writers on the
    // same field would flip the status back and forth on every tick against an
    // endpoint that neither merges nor throttles PUTs.
    let legacy = null;
    if (legacyEnabled && legacyInstanceAllowed) {
        const fromCompany = withCompany && generalSettingsStore.autoStateChangeCompanyDescEnabled;
        const fromAlone = !withCompany && generalSettingsStore.autoStateChangeAloneDescEnabled;
        legacy = {
            status: withCompany
                ? generalSettingsStore.autoStateChangeCompanyStatus
                : generalSettingsStore.autoStateChangeAloneStatus,
            description: fromCompany
                ? generalSettingsStore.autoStateChangeCompanyDesc
                : fromAlone
                  ? generalSettingsStore.autoStateChangeAloneDesc
                  : ''
        };
    }

    const decision = decideAutoStatus({
        rules: autoStatusRulesStore.rules,
        context: buildAutoStatusContext(locationStore, friendStore),
        legacy,
        blendLegacy: generalSettingsStore.autoStateChangeRulesBlendLegacy
    });

    if (!decision) {
        // In a room, nothing matching: still the right moment to put things back if a
        // rule changed them a minute ago - the friend left, or the instance changed.
        applyAutoStatusFallback(userStore, autoStatusRulesStore);
        return;
    }

    if (decision.status === currentStatus) {
        return;
    }

    // Remember what it was, but only for a change this feature is responsible for, and
    // only the first one - otherwise a rule that keeps firing would overwrite the
    // record with its own output and there would be nothing left to restore.
    if (shouldCaptureBaseline(decision, autoStatusRulesStore.baseline)) {
        autoStatusRulesStore.captureBaseline(userStore.currentUser);
    }

    if (!autoStatusRulesStore.claimWrite(AUTO_STATUS_MIN_WRITE_GAP_MS)) {
        return;
    }

    const params = { status: decision.status };
    // Left out entirely when a rule has no signature of its own, so changing the light
    // never wipes a description the person typed by hand.
    if (decision.description) {
        params.statusDescription = decision.description;
    }

    const label = decision.source === 'rule' && decision.label ? ` (${decision.label})` : '';
    userRequest
        .saveCurrentUser(params)
        .then(() => {
            autoStatusRulesStore.releaseWrite(true);
            const text = `Status automatically changed to ${decision.status}${label}`;
            if (AppDebug.errorNoty) {
                toast.dismiss(AppDebug.errorNoty);
            }
            AppDebug.errorNoty = toast.info(text);
            console.log(text);
        })
        .catch((error) => {
            // The old path had no catch at all, so a rejected write became an
            // unhandled rejection and the engine never learned it had failed.
            autoStatusRulesStore.releaseWrite(false);
            console.error('Failed to apply automatic status change', error);
        });
}
