const FullBuff = invoke('GameServer/World/Generics/NpcBypasses/AdminFullBuff');
const Party = invoke('GameServer/Bot/AI/PartyCompanionService');
const ServerResponse = invoke('GameServer/Network/Response');

module.exports = function adminPartyBuff(session) {
    if (!session?.actor) return [];

    const members = [
        session,
        ...Party.membersForLeader(session)
    ];

    let buffed = 0;
    let effects = 0;

    for (const member of members) {
        if (!member?.actor) continue;

        try {
            const result = FullBuff.applyFullBuff(
                member,
                member.actor
            );

            buffed++;
            effects += result.applied.length;

            // Update party buff icons for the leader.
            if (member !== session) {
                session.dataSendToMe(
                    ServerResponse.partySpelled.fromActor(member.actor)
                );
            }
        } catch (error) {
            utils.infoWarn(
                'Admin',
                'Party full buff failed for %s: %s',
                member.actor.fetchName?.() || 'unknown',
                error.message
            );
        }
    }

    session.dataSendToMe(ServerResponse.speak(session.actor, {
        kind: 0,
        text: `Admin: Party full buff applied to ${buffed} members (${effects} effects, 20 minutes).`
    }));

    return members;
};
