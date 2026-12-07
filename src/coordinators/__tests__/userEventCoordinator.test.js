import { beforeEach, describe, expect, test, vi } from 'vitest';

const { database, addEntry, addFeedEntry, queueFeedNoty, loadUserDialogBioHistory, userDialog } = vi.hoisted(() => ({
    database: {
        getUserProfile: vi.fn(),
        setUserProfile: vi.fn(),
        addBioToDatabase: vi.fn()
    },
    addEntry: vi.fn(),
    addFeedEntry: vi.fn(),
    queueFeedNoty: vi.fn(),
    loadUserDialogBioHistory: vi.fn(),
    userDialog: { visible: false, id: '' }
}));

vi.mock('../../shared/utils', () => ({
    arraysMatch: (first, second) => first.length === second.length && first.every((item, i) => item === second[i])
}));
vi.mock('../../services/appConfig', () => ({ AppDebug: {} }));
vi.mock('../../services/database', () => ({ database }));
vi.mock('../avatarCoordinator', () => ({ getAvatarName: vi.fn() }));
vi.mock('../../stores/feed', () => ({ useFeedStore: () => ({ addFeedEntry }) }));
vi.mock('../../stores/friend', () => ({
    useFriendStore: () => ({ friends: new Map([['usr_1', {}]]) })
}));
vi.mock('../../stores/group', () => ({ useGroupStore: () => ({}) }));
vi.mock('../../stores/instance', () => ({ useInstanceStore: () => ({}) }));
vi.mock('../../stores/notification', () => ({ useNotificationStore: () => ({ queueFeedNoty }) }));
vi.mock('../../stores/sharedFeed', () => ({ useSharedFeedStore: () => ({ addEntry }) }));
vi.mock('../../stores/user', () => ({ useUserStore: () => ({ userDialog, loadUserDialogBioHistory }) }));
vi.mock('../../stores/world', () => ({ useWorldStore: () => ({}) }));

import { recordUserProfileChanges } from '../userEventCoordinator';

const profile = { id: 'usr_1', displayName: 'Tester', bio: '新简介', bioLinks: [] };
const existing = { bio: '旧简介', bioLinks: [] };

describe('recordUserProfileChanges', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        database.getUserProfile.mockResolvedValue(existing);
        database.addBioToDatabase.mockImplementation(async (entry) => ({ ...entry, rowId: 42 }));
        userDialog.visible = false;
        userDialog.id = '';
    });

    test('records a change between two nonempty bios and publishes the persisted row', async () => {
        await recordUserProfileChanges(profile);

        const entry = {
            created_at: expect.any(String),
            type: 'Bio',
            userId: 'usr_1',
            displayName: 'Tester',
            bio: '新简介',
            previousBio: '旧简介',
            bioLinks: [],
            previousBioLinks: []
        };
        expect(database.addBioToDatabase).toHaveBeenCalledWith(entry);
        expect(queueFeedNoty).toHaveBeenCalledWith(entry);
        expect(addEntry).toHaveBeenCalledWith(entry);
        expect(addFeedEntry).toHaveBeenCalledWith({ ...entry, rowId: 42 });
        expect(database.setUserProfile).toHaveBeenCalledWith({
            id: profile.id,
            bio: profile.bio,
            bioLinks: profile.bioLinks
        });
    });

    test('uses a first nonempty bio as the baseline', async () => {
        database.getUserProfile.mockResolvedValue({ bio: '', bioLinks: [] });
        await recordUserProfileChanges(profile);

        expect(database.addBioToDatabase).not.toHaveBeenCalled();
        expect(database.setUserProfile).toHaveBeenCalledWith({ id: profile.id, bio: profile.bio, bioLinks: [] });
    });

    test('does not replace the last known text after a transient empty response', async () => {
        await recordUserProfileChanges({ ...profile, bio: '' });

        expect(database.addBioToDatabase).not.toHaveBeenCalled();
        expect(database.setUserProfile).not.toHaveBeenCalled();
    });

    test('records a link-only change even if the response omits the bio text', async () => {
        const bioLinks = ['https://example.com/'];
        await recordUserProfileChanges({ ...profile, bio: '', bioLinks });

        expect(database.addBioToDatabase).toHaveBeenCalledWith(
            expect.objectContaining({ bio: existing.bio, previousBio: existing.bio, bioLinks, previousBioLinks: [] })
        );
    });

    test('ignores unchanged profiles and profiles of users who are not friends', async () => {
        await recordUserProfileChanges({ ...profile, bio: existing.bio });
        await recordUserProfileChanges({ ...profile, id: 'usr_2' });

        expect(database.addBioToDatabase).not.toHaveBeenCalled();
        expect(database.getUserProfile).toHaveBeenCalledTimes(1);
    });

    test('reloads the matching open bio history after persisting the change', async () => {
        userDialog.visible = true;
        userDialog.id = profile.id;

        await recordUserProfileChanges(profile);

        expect(loadUserDialogBioHistory).toHaveBeenCalledWith(profile.id);
    });

    test('keeps another user’s open bio history in place', async () => {
        userDialog.visible = true;
        userDialog.id = 'usr_9';

        await recordUserProfileChanges(profile);

        expect(loadUserDialogBioHistory).not.toHaveBeenCalled();
    });
});
