const ServerResponse = invoke('GameServer/Network/Response');
const World          = invoke('GameServer/World/World');
const DataCache      = invoke('GameServer/DataCache');
const Item           = invoke('GameServer/Item/Item');
const SummonControl  = invoke('GameServer/Npc/SummonControl');
const TradeService   = invoke('GameServer/Bot/TradeService');
const merchantPurchaseItems = invoke('GameServer/Network/MerchantPurchaseItems');

function merchantDemandRows(actor, store) {
    const rows = [];

    TradeService.nativeStoreItems(store).forEach((storeItem) => {
        const inventoryItem = actor.backpack.fetchItems().find((item) => (
            item.fetchSelfId() === storeItem.selfId &&
            !item.fetchEquipped() &&
            item.fetchSelfId() !== 57
        ));

        if (inventoryItem) {
            const quote = TradeService.storeSaleQuote(store, storeItem, actor, inventoryItem);
            rows.push({
                item: inventoryItem,
                amount: Math.min(inventoryItem.fetchAmount(), quote.count),
                price: quote.price
            });
            return;
        }

        DataCache.fetchItemFromSelfId(storeItem.selfId, (item) => {
            rows.push({
                item: new Item(storeItem.objectId, {
                    ...utils.crushOb(item),
                    amount: 0,
                    price: storeItem.price
                }),
                amount: 0,
                price: storeItem.price
            });
        });
    });

    return rows;
}

function sendNotTrading(session) {
    session.dataSendToMe(ServerResponse.speak(session.actor, { kind: 0, text: "This merchant is not trading right now." }));
    session.dataSendToMe(ServerResponse.actionFailed());
}

function openMerchantTradeWindow(session, merchant) {
    const store = merchant.fetchPrivateStore && merchant.fetchPrivateStore();
    if (!store || !store.items || store.items.length === 0) {
        sendNotTrading(session);
        return;
    }

    TradeService.refreshStorePrices(store, session.actor);
    store.revision = Math.max(1, Number(store.revision || 1));
    session.activeMerchantTrade = {
        merchant,
        store,
        revision: store.revision,
        prices: Object.fromEntries(TradeService.nativeStoreItems(store).map((line) => [Number(line.selfId), Number(line.price)]))
    };
    session.viewedPrivateStoreSeller = merchant;

    if (store.storeType === 1) {
        session.dataSendToMe(store.nativePlayerStore === true
            ? ServerResponse.privateStoreListSell(merchant, session.actor)
            : ServerResponse.purchaseList(
                merchantPurchaseItems(store),
                session.actor.backpack.fetchTotalAdena()
            ));
        session.dataSendToMe(ServerResponse.actionFailed());
        return;
    }

    if (store.storeType === 3) {
        const rows = merchantDemandRows(session.actor, store);
        session.activeMerchantTrade.saleQuotes = new Map(rows.map(row => [row.item.fetchId(),
            { selfId: row.item.fetchSelfId(), price: row.price, amount: row.amount }]));
        // Finish the interaction before opening WTB so the C4 client can move
        // while keeping the buyer targeted, as with manufacture windows.
        session.dataSendToMe(ServerResponse.actionFailed());
        session.dataSendToMe(ServerResponse.privateStoreListBuy(
            merchant,
            rows,
            session.actor.backpack.fetchTotalAdena()
        ));
    }
}

function privateStoreTitle(actor) {
    return actor.fetchPrivateStore?.()?.title || actor.fetchTitle() || '';
}

function sendPrivateStoreMessage(session, actor) {
    const storeType = actor.fetchPrivateStoreType?.();
    const title = privateStoreTitle(actor);
    if (storeType === 3) {
        session.dataSendToMe(ServerResponse.privateStoreBuyMsg(actor, title));
    } else if (storeType === 1) {
        session.dataSendToMe(ServerResponse.privateStoreMsg(actor, title));
    } else if (storeType === 5) {
        session.dataSendToMe(ServerResponse.recipeShopMsg(actor));
    }
}

function openManufactureWindow(session, crafter) {
    session.viewedPrivateStoreSeller = crafter;
    // C4 treats a manufacture list as an interaction, not a store-state update.
    // Finish that interaction before opening the list so selecting another target
    // is not blocked by the client after the window is closed.
    session.dataSendToMe(ServerResponse.actionFailed());
    session.dataSendToMe(ServerResponse.recipeShopSellList(crafter, session.actor));
}

// --- TARGET VITALS (FLOATING TITLE AND STATUS UPDATE) START ---
const targetVitalsState = new WeakMap();

function restoreTargetTitle(session, targetActor) {
    if (!session?.dataSendToMe || !targetActor || typeof ServerResponse.charInfo !== 'function') return;
    try {
        session.dataSendToMe(ServerResponse.charInfo(targetActor));
    } catch (_) {}
}

function stopTargetVitalsLoop(session, restoreActor = null) {
    if (!session) return;
    const prev = targetVitalsState.get(session);
    if (prev) {
        if (prev.timer) clearInterval(prev.timer);
        targetVitalsState.delete(session);
        const actorToRestore = restoreActor || prev.targetActor;
        if (actorToRestore) restoreTargetTitle(session, actorToRestore);
        return;
    }
    if (restoreActor) restoreTargetTitle(session, restoreActor);
}

function toPercent(current, max) {
    const c = Number(current ?? 0);
    const m = Number(max ?? 0);
    if (!Number.isFinite(c) || !Number.isFinite(m) || m <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((c / m) * 100)));
}

function formatTargetFloatingTitle(targetActor) {
    const hpPct = toPercent(targetActor?.fetchHp?.(), targetActor?.fetchMaxHp?.());
    const maxCp = Number(targetActor?.fetchMaxCp?.() ?? 0);
    if (maxCp > 0) {
        const cpPct = toPercent(targetActor?.fetchCp?.(), maxCp);
        return `HP ${hpPct}% | CP ${cpPct}%`;
    }
    return `HP ${hpPct}%`;
}

function emitTargetFloatingTitle(session, targetActor, stateObj = null, force = false) {
    if (!session?.dataSendToMe || !targetActor || typeof ServerResponse.charInfo !== 'function') return false;
    const titleText = formatTargetFloatingTitle(targetActor);
    const now = Date.now();
    const keepAliveExpired = !stateObj || !stateObj.lastSentAt || (now - stateObj.lastSentAt) >= 1000;
    if (!force && stateObj && stateObj.lastTitle === titleText && !keepAliveExpired) {
        return false;
    }
    session.dataSendToMe(ServerResponse.charInfo(targetActor, titleText));
    if (stateObj) {
        stateObj.lastTitle = titleText;
        stateObj.lastSentAt = now;
    }
    return true;
}

function targetVitalsSnapshot(targetActor) {
    return [
        targetActor.fetchHp(),
        targetActor.fetchMaxHp(),
        targetActor.fetchMp(),
        targetActor.fetchMaxMp(),
        targetActor.fetchCp?.() || 0,
        targetActor.fetchMaxCp?.() || 0
    ].map(value => Number(value) || 0);
}

function emitTargetVitalsUpdate(session, targetActor, stateObj, force = false) {
    if (!session?.dataSendToMe || !targetActor
        || typeof targetActor.fetchHp !== 'function'
        || typeof targetActor.fetchMaxHp !== 'function'
        || typeof targetActor.fetchMp !== 'function'
        || typeof targetActor.fetchMaxMp !== 'function') return false;
    const snapshot = targetVitalsSnapshot(targetActor);
    if (!force && stateObj.lastVitals
        && snapshot.every((value, index) => value === stateObj.lastVitals[index])) return false;

    session.dataSendToMe(invoke('GameServer/Actor/Actor').vitalsPacket(targetActor));
    stateObj.lastVitals = snapshot;
    return true;
}

function startTargetVitalsLoop(session, actor, targetActor, selectionOnly = false) {
    const prev = targetVitalsState.get(session);
    const prevActor = (prev && prev.targetActor !== targetActor) ? prev.targetActor : null;
    stopTargetVitalsLoop(session, prevActor);

    if (selectionOnly || !session?.dataSendToMe || !actor || !targetActor) return;
    if (Number(actor.fetchId?.() ?? 0) === Number(targetActor.fetchId?.() ?? 0)) return;

    const targetId = Number(targetActor.fetchId?.() ?? 0);
    if (!targetId) return;

    const stateObj = { timer: null, targetActor, lastTitle: null, lastSentAt: 0, lastVitals: null };
    emitTargetFloatingTitle(session, targetActor, stateObj, true);
    emitTargetVitalsUpdate(session, targetActor, stateObj, true);

    const timer = setInterval(() => {
        try {
            if (!session?.actor || session.actor !== actor || !session?.dataSendToMe) {
                stopTargetVitalsLoop(session, targetActor);
                return;
            }
            if (Number(actor.fetchDestId?.() ?? 0) !== targetId) {
                stopTargetVitalsLoop(session, targetActor);
                return;
            }
            if (targetActor?.state?.fetchDead?.()) {
                stopTargetVitalsLoop(session, targetActor);
                emitTargetVitalsUpdate(session, targetActor, stateObj, true);
                return;
            }
            const titleUpdated = emitTargetFloatingTitle(session, targetActor, stateObj, false);
            emitTargetVitalsUpdate(session, targetActor, stateObj, titleUpdated);
        } catch (error) {
            stopTargetVitalsLoop(session, targetActor);
            utils.infoWarn('Select', 'target vitals update failed: %s', error?.message || error);
        }
    }, 250);

    if (typeof timer.unref === 'function') timer.unref();
    stateObj.timer = timer;
    targetVitalsState.set(session, stateObj);
}
// --- TARGET VITALS (FLOATING TITLE AND STATUS UPDATE) END ---

function select(session, actor, data) {
    const Generics = invoke(path.actor);
    const moveGeneration = Number(actor.moveRequestGeneration || 0);
    const isCurrent = () => session.actor === actor
        && Number(actor.moveRequestGeneration || 0) === moveGeneration;
    // AI target refreshes are not client double-clicks. Combat planners
    // choose whether to cast, finish with a weapon, or hold their attack.
    const selectionOnly = session?.constructor?.name === 'BotSession'
        || String(session?.accountId || '').startsWith('bot_');
    if (selectionOnly && Number(actor.fetchDestId()) === Number(data.id)) return;

    if (actor.fetchId() === data.id) { // Click on self
        stopTargetVitalsLoop(session);
        actor.setDestId(actor.fetchId());
        session.dataSendToMe(ServerResponse.destSelected(actor.fetchDestId()));
        session.dataSendToMe(ServerResponse.relationChanged(actor));
        return;
    }

    const afkProjection = invoke('GameServer/AfkTrade/AfkTradeService').findProjection(data.id);
    if (afkProjection) {
        const merchant = afkProjection.actor;
        if (merchant.fetchId() !== actor.fetchDestId()) {
            actor.setDestId(merchant.fetchId());
            session.dataSendToMe(ServerResponse.destSelected(actor.fetchDestId()));
            session.dataSendToMe(ServerResponse.relationChanged(merchant));
            return;
        }
        sendPrivateStoreMessage(session, merchant);
        openMerchantTradeWindow(session, merchant);
        return;
    }

    // Check BotManager sessions first (bots may not be in World.user.sessions)
    const BotManager = invoke('GameServer/Bot/BotManager');
    const botSession = BotManager.sessions.find(s => Number(s.actor?.fetchId()) === Number(data.id));

    if (botSession) {
        const user = botSession.actor;
        invoke('GameServer/Bot/BotAI').promoteForPlayerInteraction(botSession, 'player_selected', session);
        if (user.fetchId() !== actor.fetchDestId()) { // First click on bot
            actor.setDestId(user.fetchId());
            session.dataSendToMe(ServerResponse.destSelected(actor.fetchDestId()));
            session.dataSendToMe(ServerResponse.relationChanged(user));
            startTargetVitalsLoop(session, actor, user, selectionOnly);
            return;
        }
        // Second click on bot
        if (user.fetchPrivateStoreType && user.fetchPrivateStoreType() !== 0) {
            utils.infoWarn('Select', 'Second click on bot "%s" with private store type %d. Plan: %s', user.fetchName(), user.fetchPrivateStoreType(), botSession.plan);
            session.viewedPrivateStoreSeller = user;
            const isMerchantBot = botSession.plan === 'merchant';
            if (user.fetchPrivateStoreType() === 5) {
                openManufactureWindow(session, user);
            } else if (isMerchantBot) {
                utils.infoSuccess('Select', 'Opening native merchant trade window for bot "%s"', user.fetchName());
                sendPrivateStoreMessage(session, user);
                openMerchantTradeWindow(session, user);
            } else if (user.fetchPrivateStoreType() === 1) {
                sendPrivateStoreMessage(session, user);
                session.dataSendToMe(ServerResponse.privateStoreListSell(user, session.actor));
            } else if (user.fetchPrivateStoreType() === 3) {
                sendPrivateStoreMessage(session, user);
                openMerchantTradeWindow(session, user);
            }
            return;
        }
        // A configured merchant with its store closed (restocking) is not a target.
        if (botSession.plan === 'merchant') {
            sendNotTrading(session);
            return;
        }
        Generics.attackRequest(session, actor, data);
        return;
    }

    // Fallback to World lookups for non-bot entities
    World.fetchNpc(data.id).then((npc) => {
        if (session.actor !== actor) return;
        // Another AI pass can select this target while the lookup is pending.
        if (selectionOnly && Number(actor.fetchDestId()) === Number(npc.fetchId())) return;
        if (npc.fetchId() !== actor.fetchDestId()) { // First click on a Creature
            stopTargetVitalsLoop(session);
            actor.setDestId(npc.fetchId());
            session.dataSendToMe(ServerResponse.destSelected(actor.fetchDestId(), actor.fetchLevel() - npc.fetchLevel()));
            actor.statusUpdateVitals(npc);
        }
        else { // Second click on same Creature
            if (!isCurrent()) return;
            if (npc.fetchIsSummon?.() === true && Number(npc.fetchOwnerId?.()) === Number(actor.fetchId())) {
                SummonControl.showStatusWindow(session, actor, npc);
                return;
            }

            Generics.attackRequest(session, actor, data);
        }
    }).catch(() => {
        World.fetchItem(data.id).then(() => {
            if (isCurrent()) Generics.pickupRequest(session, actor, data);
        }).catch(() => {
            World.fetchUser(data.id).then((user) => {
                if (session.actor !== actor) return;
                if (selectionOnly && Number(actor.fetchDestId()) === Number(user.fetchId())) return;
                if (user.fetchId() !== actor.fetchDestId()) { // First click on a User
                    actor.setDestId(user.fetchId());
                    session.dataSendToMe(ServerResponse.destSelected(actor.fetchDestId()));
                    session.dataSendToMe(ServerResponse.relationChanged(user));
                    startTargetVitalsLoop(session, actor, user, selectionOnly);
                }
                else { // Second click on same User
                    if (!isCurrent()) return;
                    if (user.fetchPrivateStoreType && user.fetchPrivateStoreType() !== 0) {
                        session.viewedPrivateStoreSeller = user;
                        if (user.fetchPrivateStoreType() === 1) {
                            sendPrivateStoreMessage(session, user);
                            session.dataSendToMe(ServerResponse.privateStoreListSell(user, session.actor));
                        } else if (user.fetchPrivateStoreType() === 3) {
                            sendPrivateStoreMessage(session, user);
                            openMerchantTradeWindow(session, user);
                        } else if (user.fetchPrivateStoreType() === 5) {
                            openManufactureWindow(session, user);
                        }
                        return;
                    }
                    Generics.attackRequest(session, actor, data);
                }
            }).catch(() => {
                if (!isCurrent()) return;
                // C4 keeps a clicked object's Action pending until the server
                // answers. A stale ground object must not lock client input.
                session.dataSendToMe(ServerResponse.actionFailed());
                session.dataSendToMe(ServerResponse.deleteOb(data.id));
                utils.infoWarn('GameServer', 'unknown World Id %d', data.id);
            });
        });
    });
}

module.exports = select;
