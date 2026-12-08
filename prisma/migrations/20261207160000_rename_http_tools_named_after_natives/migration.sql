-- `set_conversation_priority` is a new native tool (issue #1985), and a native name is RESERVED: the assembly
-- drops any other tool that claims it, granted or not (src/graph/tools/unique-names.ts, #457). A
-- tenant's HTTP or code tool already named `set_conversation_priority` would stop reaching the model the
-- moment this code ships, so it moves to the first free `<name>_N` in its own tenant, free in BOTH
-- tables because they are one namespace to the model. Same body as 20261001120000, itself the body of 20260909120000 (its first block;
-- the grant and guidance moves of that file were about a RENAMED native and do not apply to a new
-- one), including the console's `normalizeToolName` as `pg_temp.console_tool_name`, the label that
-- follows the name, the operator's rules that follow the row, and one audit line per moved row plus
-- one per agent whose system prompt names the tool.
-- `tests/prisma/native-tool-names-renamed-by-migration.test.ts` asks for this file by name.
--
-- Two things this file does past that body. A row is matched by the name the MODEL sees
-- (`sanitizeToolName`, mirrored here as `pg_temp.console_tool_name`), not the stored spelling: an older
-- write path kept a name like `Set_Conversation_Priority`, which still reaches the model as the native's
-- name, and a free `_N` is judged the same way. And the operator's settings that name the tool follow
-- it too: a Decisions rule whose action calls it (`monitoring.decisions.rules[].action.tool`, where the
-- native name is not a rule action and would reject the whole block) and the factual grounding source
-- list (`guardrails.factualGrounding.sourceTools`). A rule's trigger state is keyed by its content, so a
-- moved rule starts with an empty state, as after an edit in the console.
-- `tests/prisma/conversation-priority-rename-migration.test.ts` runs this file.
--
-- FORCE ROW LEVEL SECURITY binds the table owner too, so the owner's writes would reach zero rows
-- and report success. Lifted on the tables this file writes or reads for the file and put back
-- (.claude/rules/prisma.md), inside the file's OWN transaction: without it a failure between the
-- lift and the restore leaves the five tables without FORCE, the table owner outside the tenant
-- policy, and `migrate deploy` does not roll that back on its own.
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.console_tool_name(label text) RETURNS text
LANGUAGE sql IMMUTABLE AS $fn$
  SELECT coalesce(
    nullif(
      left(
        regexp_replace(
          regexp_replace(
            regexp_replace(
              lower(translate(label COLLATE "C", 'ÀÁÂÃÄÅÇÈÉÊËÌÍÎÏÑÒÓÔÕÖÙÚÛÜÝàáâãäåçèéêëìíîïñòóôõöùúûüýÿĀāĂăĄąĆćĈĉĊċČčĎďĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĨĩĪīĬĭĮįİĴĵĶķĹĺĻļĽľŃńŅņŇňŌōŎŏŐőŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŨũŪūŬŭŮůŰűŲųŴŵŶŷŸŹźŻżŽžƠơƯưǍǎǏǐǑǒǓǔǕǖǗǘǙǚǛǜǞǟǠǡǦǧǨǩǪǫǬǭǰǴǵǸǹǺǻȀȁȂȃȄȅȆȇȈȉȊȋȌȍȎȏȐȑȒȓȔȕȖȗȘșȚțȞȟȦȧȨȩȪȫȬȭȮȯȰȱȲȳḀḁḂḃḄḅḆḇḈḉḊḋḌḍḎḏḐḑḒḓḔḕḖḗḘḙḚḛḜḝḞḟḠḡḢḣḤḥḦḧḨḩḪḫḬḭḮḯḰḱḲḳḴḵḶḷḸḹḺḻḼḽḾḿṀṁṂṃṄṅṆṇṈṉṊṋṌṍṎṏṐṑṒṓṔṕṖṗṘṙṚṛṜṝṞṟṠṡṢṣṤṥṦṧṨṩṪṫṬṭṮṯṰṱṲṳṴṵṶṷṸṹṺṻṼṽṾṿẀẁẂẃẄẅẆẇẈẉẊẋẌẍẎẏẐẑẒẓẔẕẖẗẘẙẠạẢảẤấẦầẨẩẪẫẬậẮắẰằẲẳẴẵẶặẸẹẺẻẼẽẾếỀềỂểỄễỆệỈỉỊịỌọỎỏỐốỒồỔổỖỗỘộỚớỜờỞởỠỡỢợỤụỦủỨứỪừỬửỮữỰựỲỳỴỵỶỷỸỹKÅ^`¨¯´·¸ʰʱʲʳʴʵʶʷʸʹʺʻʼʽʾʿˀˁ˂˃˄˅ˆˇˈˉˊˋˌˍˎˏːˑ˒˓˔˕˖˗˘˙˚˛˜˝˞˟ˠˡˢˣˤ˥˦˧˨˩˪˫ˬ˭ˮ˯˰˱˲˳˴˵˶˷˸˹˺˻˼˽˾˿̴̵̶̷̸̡̢̧̨̛̖̗̘̙̜̝̞̟̠̣̤̥̦̩̪̫̬̭̮̯̰̱̲̳̹̺̻̼͇͈͉͍͎͓͔͕͖̀́̂̃̄̅̆̇̈̉̊̋̌̍̎̏̐̑̒̓̔̽̾̿̀́͂̓̈́͆͊͋͌͐͑͒͗̕̚͟͢͝͞͠͡ͅʹ͵ͺ΄΅·҃҄҅҆҇ՙְֱֲֳִֵֶַָׇֹֺֻּֽֿׁׂًٌٍَُِّْ֑֖֛֢֣֤֥֦֧֪ׅ֚֭֮֒֓֔֕֗֘֙֜֝֞֟֠֡֨֩֫֬֯ׄٗ٘۟۠ۥۦ۪ܱܴܷܸܹܻܼܾ݂݄݆݈۫۬ܰܲܳܵܶܺܽܿ݀݁݃݅݇݉݊ަާިީުޫެޭޮޯް߲߫߬߭߮߯߰߱߳ߴߵ࢙࢚࢛࠘࠙࢘࢜࢝࢞࢟ࣉ़्ࣰࣱࣲ࣏࣐࣑࣒ࣣࣦࣩ࣭࣮࣯ࣶࣹࣺ॒࣊࣋࣌࣍࣎ࣤࣥࣧࣨ࣪࣫࣬ࣳࣴࣵࣷࣸࣻࣼࣽࣾ॑॓॔ॱ়਼઼্੍્૽૾૿଼୍୕఼಼்్್഻഼്්ฺ็่้๊๋์๎຺່້໊໋໌༹༘༙༵༷༾༿့྄္်࿆ྂྃ྆྇ၣၤၩၪၫၬၭႇႈႉႊႋႌႍႏႚႛ᜔᜕᜴፝፞፟៉៊់៌៍៎៏័៑្៓᩠᤻᩿᪵᪶᪷᪸᪹᪺᪽᤹៝᤺᩵᩶᩷᩸᩹᩺᩻᩼᪰᪱᪲᪳᪴᪻᪼᪾᫃᫄᫊᫁᫂᫅᫆᫇᫈᫉᫋᫏᫐᫑᫒᫓᫔᫕᫖᫗᫘᫙᫚᫛᫜᫝᫠᫡᫢᫣᫤᫥᫦᫧᫨᫩᫪᫫᬴᯦᭄᮪᮫᯲᯳᭬᭫᭭᭮᭯᭰᭱᭲᭳ᰶ᰷ᱸᱹᱺᱻᱼᱽ᳐᳑᳒᳓᳔᳕᳖᳗᳘᳙᳜᳝᳞᳟᳚᳛᳠᳡᳢᳣᳤᳥᳦᳧᳨᳭᳴᳷᳸᳹ᴬᴭᴮᴯᴰᴱᴲᴳᴴᴵᴶᴷᴸᴹᴺᴻᴼᴽᴾᴿᵀᵁᵂᵃᵄᵅᵆᵇᵈᵉᵊᵋᵌᵍᵎᵏᵐᵑᵒᵓᵔᵕᵖᵗᵘᵙᵚᵛᵜᵝᵞᵟᵠᵡᵢᵣᵤᵥᵦᵧᵨᵩᵪᶛᶜᶝᶞᶟᶠᶡᶢᶣᶤᶥᶦᶧᶨᶩᶪᶫᶬᶭᶮᶯᶰᶱᶲᶳᶴᶵᶶᶷᶸᶹᶺᶻᶼᶽᶾ᷎᷺᷊᷏᷹᷽᷿᷷᷸᷄᷅᷆᷇᷈᷉᷋᷌᷵᷻᷾᷶᷼᷍᾽᾿῀῁῍῎῏῝῞῟῭΅`´῾⳯⳰⳱ⸯ゙゚〪〭〮〯〫〬゛゜ー꙯꙼꙽ꙿꚜꚝ꛰꛱꜀꜁꜂꜃꜄꜅꜆꜇꜈꜉꜊꜋꜌꜍꜎꜏꜐꜑꜒꜓꜔꜕꜖ꜗꜘꜙꜚꜛꜜꜝꜞꜟ꜠꜡ꞈ꞉꞊꟱ꟸꟹ꠆꠬꣄꤫꤬꤭꣠꣡꣢꣣꣤꣥꣦꣧꣨꣩꣪꣫꣬꣭꣮꣯꣰꣱꤮꦳꥓꧀ꧥꩻꩼꩽ꪿ꫀ꫁ꫂ꫶꭛ꭜꭝꭞꭟꭩ꭪꭫꯬꯭ﬞ︧︨︩︪︫︬︭︠︡︢︣︤︥︦︮︯＾｀ｰﾞﾟ￣𐋠𐞀𐞁𐞂𐞃𐞄𐞅𐞇𐞈𐞉𐞊𐞋𐞌𐞍𐞎𐞏𐞐𐞑𐞒𐞓𐞔𐞕𐞖𐞗𐞘𐞙𐞚𐞛𐞜𐞝𐞞𐞟𐞠𐞡𐞢𐞣𐞤𐞥𐞦𐞧𐞨𐞩𐞪𐞫𐞬𐞭𐞮𐞯𐞰𐞲𐞳𐞴𐞵𐞶𐞷𐞸𐞹𐞺𐨹𐨿𐨺𐫦𐨸𐫥𐴢𐴣𐴤𐴥𐴦𐴧𐵎𐵩𐵪𐵫𐵬𐵭𐻺𑂺𑅳𑇊𑁆𑁰𑂹𑄳𑄴𑇀𐻽𐻾𐻿𐽆𐽇𐽋𐽍𐽎𐽏𐽐𐾃𐾅𐽈𐽉𐽊𐽌𐾂𐾄𑇋𑇌𑈶𑋩𑌻𑌼𑈵𑋪𑍍𑏎𑏏𑏐𑍦𑍧𑍨𑍩𑍪𑍫𑍬𑍰𑍱𑍲𑍳𑍴𑏒𑏓𑏡𑏢𑑆𑓃𑗀𑚷𑠺𑥃𑵂𑑂𑓂𑖿𑘿𑚶𑜫𑠹𑤽𑤾𑧠𑨴𑩇𑪙𑰿𑵄𑵅𑶗𑷙𑽁𑽂𑽚𓑇𓑈𓑉𓑊𓑋𓑌𓑍𓑎𓑏𓑐𓑑𓑒𓑓𓑔𓑕𖫰𖫱𖫲𖫳𖫴𖄯𖬰𖬱𖬲𖬳𖬴𖬵𖬶𖵫𖵬𖾏𖾐𖾑𖾒𖾓𖾔𖾕𖾖𖾗𖾘𖾙𖾚𖾛𖾜𖾝𖾞𖾟𖿰𖿱𚿰𚿱𚿲𚿳𚿵𚿶𚿷𚿸𚿹𚿺𚿻𚿽𚿾𜼀𜼁𜼂𜼃𜼄𜼅𜼆𜼇𜼈𜼉𜼊𜼋𜼌𜼍𜼎𜼏𜼐𜼑𜼒𜼓𜼔𜼕𜼖𜼗𜼘𜼙𜼚𜼛𜼜𜼝𜼞𜼟𜼠𜼡𜼢𜼣𜼤𜼥𜼦𜼧𜼨𜼩𜼪𜼫𜼬𜼭𜼰𜼱𜼲𜼳𜼴𜼵𜼶𜼷𜼸𜼹𜼺𜼻𜼼𜼽𜼾𜼿𜽀𜽁𜽂𜽃𜽄𜽅𜽆𝅧𝅨𝅩𝅮𝅯𝅰𝅱𝅲𝅻𝅼𝅽𝅾𝅿𝆀𝆁𝆂𝆊𝆋𝅭𝆅𝆆𝆇𝆈𝆉𝆪𝆫𝆬𝆭𞀰𞀱𞀲𞀳𞀴𞀵𞀶𞀷𞀸𞀹𞀺𞀻𞀼𞀽𞀾𞀿𞁀𞁁𞁂𞁃𞁄𞁅𞁆𞁇𞁈𞁉𞁊𞁋𞁌𞁍𞁎𞁏𞁐𞁑𞁒𞁓𞁔𞁕𞁖𞁗𞁘𞁙𞁚𞁛𞁜𞁝𞁞𞁟𞁠𞁡𞁢𞁣𞁤𞁥𞁦𞁧𞁨𞁩𞁪𞁫𞁬𞁭𞥊𞗯𞣐𞣑𞣒𞣓𞣔𞣕𞣖𞄰𞄱𞄲𞄳𞄴𞄵𞄶𞊮𞋬𞋭𞋮𞋯𞗮𞥄𞥅𞥆𞥈𞥉', 'aaaaaaceeeeiiiinooooouuuuyaaaaaaceeeeiiiinooooouuuuyyaaaaaaccccccccddeeeeeeeeeegggggggghhiiiiiiiiijjkkllllllnnnnnnoooooorrrrrrssssssssttttuuuuuuuuuuuuwwyyyzzzzzzoouuaaiioouuuuuuuuuuaaaaggkkoooojggnnaaaaaaeeeeiiiioooorrrruuuusstthhaaeeooooooooyyaabbbbbbccddddddddddeeeeeeeeeeffgghhhhhhhhhhiiiikkkkkkllllllllmmmmmmnnnnnnnnoooooooopppprrrrrrrrssssssssssttttttttuuuuuuuuuuvvvvwwwwwwwwwwxxxxyyzzzzzzhtwyaaaaaaaaaaaaaaaaaaaaaaaaeeeeeeeeeeeeeeeeiiiioooooooooooooooooooooooouuuuuuuuuuuuuuyyyyyyyyka') COLLATE "C"),
              '[^a-z0-9_-]', '_', 'g'),
            '_+', '_', 'g'),
          '^_+|_+$', '', 'g'),
        64),
      ''),
    'tool')
$fn$;

ALTER TABLE "tool_definitions" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "code_tool_definitions" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "agents" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "agent_tool_selections" NO FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  r RECORD;
  ag RECORD;
  candidate TEXT;
  new_label TEXT;
  -- The name the model sees for a matched row, whatever its stored spelling.
  old_name CONSTANT TEXT := 'set_conversation_priority';
  rules_moved BIGINT[] := '{}';
  n INTEGER;
BEGIN
  -- HTTP FIRST, because that is the order the ASSEMBLY resolves a duplicate in (prepare.ts: native,
  -- document, http, code, mcp, toolpack, rag — first wins, `dropDuplicateToolNames`). The two
  -- tables are one namespace and each service refuses a name the other holds, but the pre-lock race
  -- under READ COMMITTED and an old bundle can both land two rows under one name (namespace.ts) —
  -- and for an agent granting both, the rule the operator wrote guarded the HTTP tool, because that
  -- is the one that reached the model. Walking CODE first moved the rule onto the loser and deleted
  -- the key, leaving the winner unguarded: a guard silently gone, which is the exact failure this
  -- whole block exists to prevent (review round 34).
  --
  -- Ordered in a SUBQUERY: a UNION's own ORDER BY takes output column names, not an expression over
  -- them, and the version that did aborted the deploy transaction rather than failing one statement.
  FOR r IN
    SELECT * FROM (
      SELECT 'http' AS src, id, tenant_id, name, label FROM "tool_definitions" WHERE pg_temp.console_tool_name(name) = 'set_conversation_priority'
      UNION ALL
      SELECT 'code' AS src, id, tenant_id, name, label FROM "code_tool_definitions" WHERE pg_temp.console_tool_name(name) = 'set_conversation_priority'
    ) dup
    ORDER BY CASE WHEN src = 'http' THEN 0 ELSE 1 END, id
  LOOP
    n := 2;
    LOOP
      candidate := old_name || '_' || n;
      -- ...FREE IN BOTH TABLES. One namespace reaches the model, so a candidate that only clears
      -- the table being scanned lands on the other one's row and neither survives assembly.
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM "tool_definitions" WHERE tenant_id = r.tenant_id AND pg_temp.console_tool_name(name) = candidate
      ) AND NOT EXISTS (
        SELECT 1 FROM "code_tool_definitions" WHERE tenant_id = r.tenant_id AND pg_temp.console_tool_name(name) = candidate
      );
      n := n + 1;
    END LOOP;
    new_label := CASE
      WHEN pg_temp.console_tool_name(r.label) <> old_name THEN r.label
      WHEN length(r.label || ' ' || n) > 200 THEN candidate
      ELSE r.label || ' ' || n
    END;
    IF r.src = 'http' THEN
      UPDATE "tool_definitions" SET name = candidate, label = new_label, updated_at = NOW() WHERE id = r.id;
    ELSE
      UPDATE "code_tool_definitions" SET name = candidate, label = new_label, updated_at = NOW() WHERE id = r.id;
    END IF;
    -- The target carries the KIND, because the two tables have independent id sequences and
    -- `tool:7` would otherwise name two different tools.
    INSERT INTO "audit_logs" (tenant_id, actor_id, actor_type, action, target, "before", "after", created_at)
    VALUES (
      r.tenant_id, NULL, 'system', 'tool.renamed_by_upgrade',
      CASE WHEN r.src = 'http' THEN 'tool:' ELSE 'code_tool:' END || r.id,
      jsonb_build_object('name', r.name, 'label', r.label), jsonb_build_object('name', candidate, 'label', new_label), NOW()
    );
    -- A Decisions rule that calls the tool calls it under the new name, in EVERY agent of the tenant
    -- and whether or not the agent still grants the row: the native name is not a rule action, so a
    -- rule naming it can only mean the custom tool, and left alone the reader refuses the whole block
    -- and every rule of the observer stops. Once per tenant, onto the first row moved, which is the
    -- one the assembly resolved the name to (HTTP first, then by id).
    IF NOT (r.tenant_id = ANY (rules_moved)) THEN
      UPDATE "agents"
      SET settings = jsonb_set(
            settings,
            ARRAY['monitoring', 'decisions', 'rules'],
            (
              SELECT jsonb_agg(
                       CASE WHEN rule #>> ARRAY['action', 'tool'] = old_name
                            THEN jsonb_set(rule, ARRAY['action', 'tool'], to_jsonb(candidate))
                            ELSE rule END
                       ORDER BY ord)
              FROM jsonb_array_elements(settings #> ARRAY['monitoring', 'decisions', 'rules']) WITH ORDINALITY AS e(rule, ord)
            )
          ),
          updated_at = NOW()
      WHERE tenant_id = r.tenant_id
        AND jsonb_typeof(settings #> ARRAY['monitoring', 'decisions', 'rules']) = 'array'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(settings #> ARRAY['monitoring', 'decisions', 'rules']) AS x(rule)
          WHERE rule #>> ARRAY['action', 'tool'] = old_name
        );
      rules_moved := rules_moved || r.tenant_id;
    END IF;
    -- ...AND THE OPERATOR'S RULES FOLLOW THE ROW. `settings.toolPreconditions` and
    -- `settings.toolGuidance` are keyed by tool NAME, so a rule written for this custom tool stays
    -- on `set_conversation_priority` while the tool answers as `set_conversation_priority_N`. Left alone it does not merely go
    -- inert: `set_conversation_priority` becomes a NATIVE name the moment this code ships, so the operator's rule
    -- silently re-attaches to a DIFFERENT tool — a guard moved onto something nobody guarded, and
    -- not even the unmatched-precondition warning to say so.
    --
    -- Only agents that GRANT this row, because for an agent that does not, `set_conversation_priority` after this
    -- migration means the native tool and the rule is already about the right thing. The write
    -- boundary refuses a non-native precondition key (isGuardableToolName), so these bags arrive by
    -- agent IMPORT, which copies settings verbatim — the case tool-preconditions.ts names.
    FOR ag IN
      SELECT a.id
      FROM "agents" a
      JOIN "agent_tool_selections" sel
        ON sel.agent_id = a.id
       AND (
         (r.src = 'http' AND sel.tool_definition_id = r.id)
         OR (r.src = 'code' AND sel.code_tool_definition_id = r.id)
       )
      WHERE a.tenant_id = r.tenant_id
      ORDER BY a.id
    LOOP
      -- MOVE WHEN THE DESTINATION IS FREE, and REMOVE THE OLD KEY EITHER WAY. The two halves are
      -- separate statements on purpose: skipping the whole thing when the destination is already
      -- taken (a leftover `set_conversation_priority_2` rule from an earlier import) leaves the custom tool's
      -- rule sitting on `set_conversation_priority`, where the native would inherit it. A key that named a tool which no longer answers to it has to
      -- go whether or not its value found a new home.
      UPDATE "agents"
      SET settings = jsonb_set(
            settings,
            ARRAY['toolPreconditions', candidate],
            settings #> ARRAY['toolPreconditions', old_name]
          ),
          updated_at = NOW()
      WHERE id = ag.id
        AND jsonb_typeof(settings -> 'toolPreconditions') = 'object'
        AND jsonb_exists(settings -> 'toolPreconditions', old_name)
        AND NOT jsonb_exists(settings -> 'toolPreconditions', candidate);
      UPDATE "agents"
      SET settings = settings #- ARRAY['toolPreconditions', old_name],
          updated_at = NOW()
      WHERE id = ag.id
        AND jsonb_typeof(settings -> 'toolPreconditions') = 'object'
        AND jsonb_exists(settings -> 'toolPreconditions', old_name);
      UPDATE "agents"
      SET settings = jsonb_set(
            settings,
            ARRAY['toolGuidance', candidate],
            settings #> ARRAY['toolGuidance', old_name]
          ),
          updated_at = NOW()
      WHERE id = ag.id
        AND jsonb_typeof(settings -> 'toolGuidance') = 'object'
        AND jsonb_exists(settings -> 'toolGuidance', old_name)
        AND NOT jsonb_exists(settings -> 'toolGuidance', candidate);
      UPDATE "agents"
      SET settings = settings #- ARRAY['toolGuidance', old_name],
          updated_at = NOW()
      WHERE id = ag.id
        AND jsonb_typeof(settings -> 'toolGuidance') = 'object'
        AND jsonb_exists(settings -> 'toolGuidance', old_name);
      -- A grounding source picked by name keeps counting its results as evidence.
      UPDATE "agents"
      SET settings = jsonb_set(
            settings,
            ARRAY['guardrails', 'factualGrounding', 'sourceTools'],
            (
              SELECT jsonb_agg(
                       CASE WHEN t = to_jsonb(old_name) THEN to_jsonb(candidate) ELSE t END
                       ORDER BY ord)
              FROM jsonb_array_elements(settings #> ARRAY['guardrails', 'factualGrounding', 'sourceTools']) WITH ORDINALITY AS e(t, ord)
            )
          ),
          updated_at = NOW()
      WHERE id = ag.id
        AND jsonb_typeof(settings #> ARRAY['guardrails', 'factualGrounding', 'sourceTools']) = 'array'
        AND (settings #> ARRAY['guardrails', 'factualGrounding', 'sourceTools']) @> to_jsonb(ARRAY[old_name]);
    END LOOP;
    -- strpos, not LIKE: the underscore in the name is a LIKE wildcard.
    FOR ag IN
      SELECT id FROM "agents"
      WHERE tenant_id = r.tenant_id AND strpos(system_prompt, old_name) > 0
      ORDER BY id
    LOOP
      INSERT INTO "audit_logs" (tenant_id, actor_id, actor_type, action, target, "before", "after", created_at)
      VALUES (
        r.tenant_id, NULL, 'system', 'agent.prompt_names_renamed_tool', 'agent:' || ag.id,
        NULL, jsonb_build_object('tool', old_name, 'renamed', candidate), NOW()
      );
    END LOOP;
  END LOOP;
END $$;

-- A rule that still names the tool after the loop above calls a tool its tenant no longer has (deleted
-- or renamed before this upgrade). It used to report `not_granted` alone; under the now reserved name
-- the reader would refuse the whole block. It moves to the first `_N` free in its tenant, which keeps
-- it unavailable and lets the other rules run.
DO $$
DECLARE
  ag RECORD;
  candidate TEXT;
  n INTEGER;
  old_name CONSTANT TEXT := 'set_conversation_priority';
BEGIN
  FOR ag IN
    SELECT id, tenant_id FROM "agents"
    WHERE jsonb_typeof(settings #> ARRAY['monitoring', 'decisions', 'rules']) = 'array'
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(settings #> ARRAY['monitoring', 'decisions', 'rules']) AS x(rule)
        WHERE rule #>> ARRAY['action', 'tool'] = old_name
      )
    ORDER BY id
  LOOP
    n := 2;
    LOOP
      candidate := old_name || '_' || n;
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM "tool_definitions" WHERE tenant_id = ag.tenant_id AND pg_temp.console_tool_name(name) = candidate
      ) AND NOT EXISTS (
        SELECT 1 FROM "code_tool_definitions" WHERE tenant_id = ag.tenant_id AND pg_temp.console_tool_name(name) = candidate
      );
      n := n + 1;
    END LOOP;
    UPDATE "agents"
    SET settings = jsonb_set(
          settings,
          ARRAY['monitoring', 'decisions', 'rules'],
          (
            SELECT jsonb_agg(
                     CASE WHEN rule #>> ARRAY['action', 'tool'] = old_name
                          THEN jsonb_set(rule, ARRAY['action', 'tool'], to_jsonb(candidate))
                          ELSE rule END
                     ORDER BY ord)
            FROM jsonb_array_elements(settings #> ARRAY['monitoring', 'decisions', 'rules']) WITH ORDINALITY AS e(rule, ord)
          )
        ),
        updated_at = NOW()
    WHERE id = ag.id;
  END LOOP;
END $$;

ALTER TABLE "agent_tool_selections" FORCE ROW LEVEL SECURITY;
ALTER TABLE "agents" FORCE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;
ALTER TABLE "code_tool_definitions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "tool_definitions" FORCE ROW LEVEL SECURITY;

COMMIT;
