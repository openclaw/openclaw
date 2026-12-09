import { foldSearchCase } from "../../shared/search-case.js";
import { AGENT_TRANSCRIPT_SEARCH_OVERFLOW_SCHEMA_VERSION } from "../../state/openclaw-schema-versions.js";
import type { PostgresSqlConnection } from "../sql-connection.js";
import {
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
  type SqliteDatabaseFactKey,
} from "../sqlite-database-admission.js";
import { DatabaseSearchCapabilityUnavailableError } from "./capability-unavailable.js";
import type { PostgresTextSearchVersion, SearchSchema } from "./contract.js";

export const pgSearchName = (name: string) => `"${name.replaceAll('"', '""')}"`;
export const searchConfig = "openclaw_simple_unaccent";
/**
 * PostgreSQL's parser keeps dates, paths, file names and `a/b` as single lexemes
 * (`-08`, `server.py`, `/v1/models`); SQLite FTS5 unicode61 splits on every
 * non-alphanumeric character. Replacing punctuation runs before parsing gives
 * both engines the same words; the ASCII class keeps the expression locale-stable.
 */
export const postgresSearchTokenSeparators = "[[:punct:]]+";
const normalizedSearchWords = (field: string) =>
  `regexp_replace(coalesce(${field}, ''), '${postgresSearchTokenSeparators}', ' ', 'g')`;
// Pairs from the shared foldSearchCase on Unicode 17.0. Pin both sides: the stored vector and
// its sealed DDL must not change when Node updates ICU. Use simple i for U+0130 (unaccent
// removes its combining dot) so every folded scalar preserves its source character offset.
// To regenerate, for cp = 128 through 0x10ffff:
//   from = String.fromCodePoint(cp); to = from === "İ" ? "i" : foldSearchCase(from);
//   if (from !== to) append(from + to);
const searchCaseMap = new Map<string, string>();
for (const pairs of [
  "ÀàÁáÂâÃãÄäÅåÆæÇçÈèÉéÊêËëÌìÍíÎîÏïÐðÑñÒòÓóÔôÕõÖöØøÙùÚúÛûÜü",
  "ÝýÞþĀāĂăĄąĆćĈĉĊċČčĎďĐđĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĦħĨĩĪīĬĭĮįİiĲĳ",
  "ĴĵĶķĹĺĻļĽľĿŀŁłŃńŅņŇňŊŋŌōŎŏŐőŒœŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŦŧŨũŪūŬŭ",
  "ŮůŰűŲųŴŵŶŷŸÿŹźŻżŽžƁɓƂƃƄƅƆɔƇƈƉɖƊɗƋƌƎǝƏəƐɛƑƒƓɠƔɣƖɩƗɨƘƙƜɯƝɲ",
  "ƟɵƠơƢƣƤƥƦʀƧƨƩʃƬƭƮʈƯưƱʊƲʋƳƴƵƶƷʒƸƹƼƽǄǆǅǆǇǉǈǉǊǌǋǌǍǎǏǐǑǒǓǔǕǖ",
  "ǗǘǙǚǛǜǞǟǠǡǢǣǤǥǦǧǨǩǪǫǬǭǮǯǱǳǲǳǴǵǶƕǷƿǸǹǺǻǼǽǾǿȀȁȂȃȄȅȆȇȈȉȊȋȌȍ",
  "ȎȏȐȑȒȓȔȕȖȗȘșȚțȜȝȞȟȠƞȢȣȤȥȦȧȨȩȪȫȬȭȮȯȰȱȲȳȺⱥȻȼȽƚȾⱦɁɂɃƀɄʉɅʌɆɇ",
  "ɈɉɊɋɌɍɎɏͰͱͲͳͶͷͿϳΆάΈέΉήΊίΌόΎύΏώΑαΒβΓγΔδΕεΖζΗηΘθΙιΚκΛλΜμΝν",
  "ΞξΟοΠπΡρΣσΤτΥυΦφΧχΨψΩωΪϊΫϋςσϏϗϘϙϚϛϜϝϞϟϠϡϢϣϤϥϦϧϨϩϪϫϬϭϮϯϴθ",
  "ϷϸϹϲϺϻϽͻϾͼϿͽЀѐЁёЂђЃѓЄєЅѕІіЇїЈјЉљЊњЋћЌќЍѝЎўЏџАаБбВвГгДдЕе",
  "ЖжЗзИиЙйКкЛлМмНнОоПпРрСсТтУуФфХхЦцЧчШшЩщЪъЫыЬьЭэЮюЯяѠѡѢѣ",
  "ѤѥѦѧѨѩѪѫѬѭѮѯѰѱѲѳѴѵѶѷѸѹѺѻѼѽѾѿҀҁҊҋҌҍҎҏҐґҒғҔҕҖҗҘҙҚқҜҝҞҟҠҡҢң",
  "ҤҥҦҧҨҩҪҫҬҭҮүҰұҲҳҴҵҶҷҸҹҺһҼҽҾҿӀӏӁӂӃӄӅӆӇӈӉӊӋӌӍӎӐӑӒӓӔӕӖӗӘәӚӛ",
  "ӜӝӞӟӠӡӢӣӤӥӦӧӨөӪӫӬӭӮӯӰӱӲӳӴӵӶӷӸӹӺӻӼӽӾӿԀԁԂԃԄԅԆԇԈԉԊԋԌԍԎԏԐԑԒԓ",
  "ԔԕԖԗԘԙԚԛԜԝԞԟԠԡԢԣԤԥԦԧԨԩԪԫԬԭԮԯԱաԲբԳգԴդԵեԶզԷէԸըԹթԺժԻիԼլԽխԾծ",
  "ԿկՀհՁձՂղՃճՄմՅյՆնՇշՈոՉչՊպՋջՌռՍսՎվՏտՐրՑցՒւՓփՔքՕօՖֆႠⴀႡⴁႢⴂႣⴃ",
  "ႤⴄႥⴅႦⴆႧⴇႨⴈႩⴉႪⴊႫⴋႬⴌႭⴍႮⴎႯⴏႰⴐႱⴑႲⴒႳⴓႴⴔႵⴕႶⴖႷⴗႸⴘႹⴙႺⴚႻⴛႼⴜႽⴝႾⴞႿⴟ",
  "ჀⴠჁⴡჂⴢჃⴣჄⴤჅⴥჇⴧჍⴭᎠꭰᎡꭱᎢꭲᎣꭳᎤꭴᎥꭵᎦꭶᎧꭷᎨꭸᎩꭹᎪꭺᎫꭻᎬꭼᎭꭽᎮꭾᎯꭿᎰꮀᎱꮁᎲꮂᎳꮃ",
  "ᎴꮄᎵꮅᎶꮆᎷꮇᎸꮈᎹꮉᎺꮊᎻꮋᎼꮌᎽꮍᎾꮎᎿꮏᏀꮐᏁꮑᏂꮒᏃꮓᏄꮔᏅꮕᏆꮖᏇꮗᏈꮘᏉꮙᏊꮚᏋꮛᏌꮜᏍꮝᏎꮞᏏꮟ",
  "ᏐꮠᏑꮡᏒꮢᏓꮣᏔꮤᏕꮥᏖꮦᏗꮧᏘꮨᏙꮩᏚꮪᏛꮫᏜꮬᏝꮭᏞꮮᏟꮯᏠꮰᏡꮱᏢꮲᏣꮳᏤꮴᏥꮵᏦꮶᏧꮷᏨꮸᏩꮹᏪꮺᏫꮻ",
  "ᏬꮼᏭꮽᏮꮾᏯꮿᏰᏸᏱᏹᏲᏺᏳᏻᏴᏼᏵᏽᲉᲊᲐაᲑბᲒგᲓდᲔეᲕვᲖზᲗთᲘიᲙკᲚლᲛმᲜნᲝოᲞპᲟჟᲠრ",
  "ᲡსᲢტᲣუᲤფᲥქᲦღᲧყᲨშᲩჩᲪცᲫძᲬწᲭჭᲮხᲯჯᲰჰᲱჱᲲჲᲳჳᲴჴᲵჵᲶჶᲷჷᲸჸᲹჹᲺჺᲽჽᲾჾ",
  "ᲿჿḀḁḂḃḄḅḆḇḈḉḊḋḌḍḎḏḐḑḒḓḔḕḖḗḘḙḚḛḜḝḞḟḠḡḢḣḤḥḦḧḨḩḪḫḬḭḮḯḰḱḲḳḴḵ",
  "ḶḷḸḹḺḻḼḽḾḿṀṁṂṃṄṅṆṇṈṉṊṋṌṍṎṏṐṑṒṓṔṕṖṗṘṙṚṛṜṝṞṟṠṡṢṣṤṥṦṧṨṩṪṫṬṭ",
  "ṮṯṰṱṲṳṴṵṶṷṸṹṺṻṼṽṾṿẀẁẂẃẄẅẆẇẈẉẊẋẌẍẎẏẐẑẒẓẔẕẞßẠạẢảẤấẦầẨẩẪẫẬậ",
  "ẮắẰằẲẳẴẵẶặẸẹẺẻẼẽẾếỀềỂểỄễỆệỈỉỊịỌọỎỏỐốỒồỔổỖỗỘộỚớỜờỞởỠỡỢợỤụ",
  "ỦủỨứỪừỬửỮữỰựỲỳỴỵỶỷỸỹỺỻỼỽỾỿἈἀἉἁἊἂἋἃἌἄἍἅἎἆἏἇἘἐἙἑἚἒἛἓἜἔἝἕἨἠ",
  "ἩἡἪἢἫἣἬἤἭἥἮἦἯἧἸἰἹἱἺἲἻἳἼἴἽἵἾἶἿἷὈὀὉὁὊὂὋὃὌὄὍὅὙὑὛὓὝὕὟὗὨὠὩὡὪὢ",
  "ὫὣὬὤὭὥὮὦὯὧᾈᾀᾉᾁᾊᾂᾋᾃᾌᾄᾍᾅᾎᾆᾏᾇᾘᾐᾙᾑᾚᾒᾛᾓᾜᾔᾝᾕᾞᾖᾟᾗᾨᾠᾩᾡᾪᾢᾫᾣᾬᾤᾭᾥᾮᾦ",
  "ᾯᾧᾸᾰᾹᾱᾺὰΆάᾼᾳῈὲΈέῊὴΉήῌῃῘῐῙῑῚὶΊίῨῠῩῡῪὺΎύῬῥῸὸΌόῺὼΏώῼῳΩωKkÅå",
  "ℲⅎⅠⅰⅡⅱⅢⅲⅣⅳⅤⅴⅥⅵⅦⅶⅧⅷⅨⅸⅩⅹⅪⅺⅫⅻⅬⅼⅭⅽⅮⅾⅯⅿↃↄⒶⓐⒷⓑⒸⓒⒹⓓⒺⓔⒻⓕⒼⓖⒽⓗⒾⓘⒿⓙ",
  "ⓀⓚⓁⓛⓂⓜⓃⓝⓄⓞⓅⓟⓆⓠⓇⓡⓈⓢⓉⓣⓊⓤⓋⓥⓌⓦⓍⓧⓎⓨⓏⓩⰀⰰⰁⰱⰂⰲⰃⰳⰄⰴⰅⰵⰆⰶⰇⰷⰈⰸⰉⰹⰊⰺⰋⰻ",
  "ⰌⰼⰍⰽⰎⰾⰏⰿⰐⱀⰑⱁⰒⱂⰓⱃⰔⱄⰕⱅⰖⱆⰗⱇⰘⱈⰙⱉⰚⱊⰛⱋⰜⱌⰝⱍⰞⱎⰟⱏⰠⱐⰡⱑⰢⱒⰣⱓⰤⱔⰥⱕⰦⱖⰧⱗ",
  "ⰨⱘⰩⱙⰪⱚⰫⱛⰬⱜⰭⱝⰮⱞⰯⱟⱠⱡⱢɫⱣᵽⱤɽⱧⱨⱩⱪⱫⱬⱭɑⱮɱⱯɐⱰɒⱲⱳⱵⱶⱾȿⱿɀⲀⲁⲂⲃⲄⲅⲆⲇⲈⲉ",
  "ⲊⲋⲌⲍⲎⲏⲐⲑⲒⲓⲔⲕⲖⲗⲘⲙⲚⲛⲜⲝⲞⲟⲠⲡⲢⲣⲤⲥⲦⲧⲨⲩⲪⲫⲬⲭⲮⲯⲰⲱⲲⲳⲴⲵⲶⲷⲸⲹⲺⲻⲼⲽⲾⲿⳀⳁ",
  "ⳂⳃⳄⳅⳆⳇⳈⳉⳊⳋⳌⳍⳎⳏⳐⳑⳒⳓⳔⳕⳖⳗⳘⳙⳚⳛⳜⳝⳞⳟⳠⳡⳢⳣⳫⳬⳭⳮⳲⳳꙀꙁꙂꙃꙄꙅꙆꙇꙈꙉꙊꙋꙌꙍꙎꙏ",
  "ꙐꙑꙒꙓꙔꙕꙖꙗꙘꙙꙚꙛꙜꙝꙞꙟꙠꙡꙢꙣꙤꙥꙦꙧꙨꙩꙪꙫꙬꙭꚀꚁꚂꚃꚄꚅꚆꚇꚈꚉꚊꚋꚌꚍꚎꚏꚐꚑꚒꚓꚔꚕꚖꚗꚘꚙ",
  "ꚚꚛꜢꜣꜤꜥꜦꜧꜨꜩꜪꜫꜬꜭꜮꜯꜲꜳꜴꜵꜶꜷꜸꜹꜺꜻꜼꜽꜾꜿꝀꝁꝂꝃꝄꝅꝆꝇꝈꝉꝊꝋꝌꝍꝎꝏꝐꝑꝒꝓꝔꝕꝖꝗꝘꝙ",
  "ꝚꝛꝜꝝꝞꝟꝠꝡꝢꝣꝤꝥꝦꝧꝨꝩꝪꝫꝬꝭꝮꝯꝹꝺꝻꝼꝽᵹꝾꝿꞀꞁꞂꞃꞄꞅꞆꞇꞋꞌꞍɥꞐꞑꞒꞓꞖꞗꞘꞙꞚꞛꞜꞝꞞꞟ",
  "ꞠꞡꞢꞣꞤꞥꞦꞧꞨꞩꞪɦꞫɜꞬɡꞭɬꞮɪꞰʞꞱʇꞲʝꞳꭓꞴꞵꞶꞷꞸꞹꞺꞻꞼꞽꞾꞿꟀꟁꟂꟃꟄꞔꟅʂꟆᶎꟇꟈꟉꟊꟋɤ",
  "Ꟍꟍ꟎꟏Ꟑꟑ꟒ꟓ꟔ꟕꟖꟗꟘꟙꟚꟛꟜƛꟵꟶＡａＢｂＣｃＤｄＥｅＦｆＧｇＨｈＩｉＪｊＫｋＬｌＭｍＮｎＯｏＰｐＱｑＲｒ",
  "ＳｓＴｔＵｕＶｖＷｗＸｘＹｙＺｚ𐐀𐐨𐐁𐐩𐐂𐐪𐐃𐐫𐐄𐐬𐐅𐐭𐐆𐐮𐐇𐐯𐐈𐐰𐐉𐐱𐐊𐐲𐐋𐐳𐐌𐐴𐐍𐐵𐐎𐐶𐐏𐐷𐐐𐐸𐐑𐐹𐐒𐐺𐐓𐐻",
  "𐐔𐐼𐐕𐐽𐐖𐐾𐐗𐐿𐐘𐑀𐐙𐑁𐐚𐑂𐐛𐑃𐐜𐑄𐐝𐑅𐐞𐑆𐐟𐑇𐐠𐑈𐐡𐑉𐐢𐑊𐐣𐑋𐐤𐑌𐐥𐑍𐐦𐑎𐐧𐑏𐒰𐓘𐒱𐓙𐒲𐓚𐒳𐓛𐒴𐓜𐒵𐓝𐒶𐓞𐒷𐓟",
  "𐒸𐓠𐒹𐓡𐒺𐓢𐒻𐓣𐒼𐓤𐒽𐓥𐒾𐓦𐒿𐓧𐓀𐓨𐓁𐓩𐓂𐓪𐓃𐓫𐓄𐓬𐓅𐓭𐓆𐓮𐓇𐓯𐓈𐓰𐓉𐓱𐓊𐓲𐓋𐓳𐓌𐓴𐓍𐓵𐓎𐓶𐓏𐓷𐓐𐓸𐓑𐓹𐓒𐓺𐓓𐓻",
  "𐕰𐖗𐕱𐖘𐕲𐖙𐕳𐖚𐕴𐖛𐕵𐖜𐕶𐖝𐕷𐖞𐕸𐖟𐕹𐖠𐕺𐖡𐕼𐖣𐕽𐖤𐕾𐖥𐕿𐖦𐖀𐖧𐖁𐖨𐖂𐖩𐖃𐖪𐖄𐖫𐖅𐖬𐖆𐖭𐖇𐖮𐖈𐖯𐖉𐖰𐖊𐖱𐖌𐖳𐖍𐖴",
  "𐖎𐖵𐖏𐖶𐖐𐖷𐖑𐖸𐖒𐖹𐖔𐖻𐖕𐖼𐲀𐳀𐲁𐳁𐲂𐳂𐲃𐳃𐲄𐳄𐲅𐳅𐲆𐳆𐲇𐳇𐲈𐳈𐲉𐳉𐲊𐳊𐲋𐳋𐲌𐳌𐲍𐳍𐲎𐳎𐲏𐳏𐲐𐳐𐲑𐳑𐲒𐳒𐲓𐳓𐲔𐳔",
  "𐲕𐳕𐲖𐳖𐲗𐳗𐲘𐳘𐲙𐳙𐲚𐳚𐲛𐳛𐲜𐳜𐲝𐳝𐲞𐳞𐲟𐳟𐲠𐳠𐲡𐳡𐲢𐳢𐲣𐳣𐲤𐳤𐲥𐳥𐲦𐳦𐲧𐳧𐲨𐳨𐲩𐳩𐲪𐳪𐲫𐳫𐲬𐳬𐲭𐳭𐲮𐳮𐲯𐳯𐲰𐳰",
  "𐲱𐳱𐲲𐳲𐵐𐵰𐵑𐵱𐵒𐵲𐵓𐵳𐵔𐵴𐵕𐵵𐵖𐵶𐵗𐵷𐵘𐵸𐵙𐵹𐵚𐵺𐵛𐵻𐵜𐵼𐵝𐵽𐵞𐵾𐵟𐵿𐵠𐶀𐵡𐶁𐵢𐶂𐵣𐶃𐵤𐶄𐵥𐶅𑢠𑣀𑢡𑣁𑢢𑣂𑢣𑣃",
  "𑢤𑣄𑢥𑣅𑢦𑣆𑢧𑣇𑢨𑣈𑢩𑣉𑢪𑣊𑢫𑣋𑢬𑣌𑢭𑣍𑢮𑣎𑢯𑣏𑢰𑣐𑢱𑣑𑢲𑣒𑢳𑣓𑢴𑣔𑢵𑣕𑢶𑣖𑢷𑣗𑢸𑣘𑢹𑣙𑢺𑣚𑢻𑣛𑢼𑣜𑢽𑣝𑢾𑣞𑢿𑣟",
  "𖹀𖹠𖹁𖹡𖹂𖹢𖹃𖹣𖹄𖹤𖹅𖹥𖹆𖹦𖹇𖹧𖹈𖹨𖹉𖹩𖹊𖹪𖹋𖹫𖹌𖹬𖹍𖹭𖹎𖹮𖹏𖹯𖹐𖹰𖹑𖹱𖹒𖹲𖹓𖹳𖹔𖹴𖹕𖹵𖹖𖹶𖹗𖹷𖹘𖹸𖹙𖹹𖹚𖹺𖹛𖹻",
  "𖹜𖹼𖹝𖹽𖹞𖹾𖹟𖹿𖺠𖺻𖺡𖺼𖺢𖺽𖺣𖺾𖺤𖺿𖺥𖻀𖺦𖻁𖺧𖻂𖺨𖻃𖺩𖻄𖺪𖻅𖺫𖻆𖺬𖻇𖺭𖻈𖺮𖻉𖺯𖻊𖺰𖻋𖺱𖻌𖺲𖻍𖺳𖻎𖺴𖻏𖺵𖻐𖺶𖻑𖺷𖻒",
  "𖺸𖻓𞤀𞤢𞤁𞤣𞤂𞤤𞤃𞤥𞤄𞤦𞤅𞤧𞤆𞤨𞤇𞤩𞤈𞤪𞤉𞤫𞤊𞤬𞤋𞤭𞤌𞤮𞤍𞤯𞤎𞤰𞤏𞤱𞤐𞤲𞤑𞤳𞤒𞤴𞤓𞤵𞤔𞤶𞤕𞤷𞤖𞤸𞤗𞤹𞤘𞤺𞤙𞤻𞤚𞤼",
  "𞤛𞤽𞤜𞤾𞤝𞤿𞤞𞥀𞤟𞥁𞤠𞥂𞤡𞥃",
]) {
  const scalars = Array.from(pairs);
  for (let i = 0; i < scalars.length; i += 2) {
    searchCaseMap.set(scalars[i]!, scalars[i + 1]!);
  }
}
const changed = [...searchCaseMap.keys()].join("");
const changedQueryCase = new RegExp(`[A-Z${changed}]`, "gu");

export function foldPostgresSearchLiteral(text: string): string {
  return /\P{ASCII}/u.test(text)
    ? text.replace(changedQueryCase, (c) => searchCaseMap.get(c) ?? c.toLowerCase())
    : foldSearchCase(text);
}

export function postgresSearchFoldMapSql(): string {
  // Existing readers seal view definitions. Keep the map on the server, not on the wire for
  // each excerpt or positional recheck. Match unchanged runs, not a translate scan per scalar.
  return `CREATE VIEW openclaw_search_case_map AS SELECT
    '${JSON.stringify(Object.fromEntries(searchCaseMap))}'::jsonb AS substitutions, '([${changed}])|([^${changed}]+)'::text AS pattern;`;
}

// The caller supplies the original spelling as fold_input.value. Trigger writes, backfills,
// long-document rechecks and headlines all use the same one-scalar projection.
export const postgresSearchFoldExpression = `CASE WHEN length(fold_input.value) = octet_length(fold_input.value)
  THEN lower(fold_input.value COLLATE "C") ELSE (
    SELECT string_agg(coalesce(substitutions ->> part[1], lower(part[2] COLLATE "C")), '' ORDER BY n)
    FROM openclaw_search_case_map, regexp_matches(fold_input.value COLLATE "C", pattern, 'g')
      WITH ORDINALITY AS m(part, n)) END`;

export function postgresSearchFoldStorageSql(params: {
  table: string;
  field: string;
  sync: string;
  index: string;
  transcript?: boolean;
}): string {
  const { table, field, sync, index } = params;
  const split = normalizedSearchWords(`NEW.${field}`);
  // Updating only the new derived column backfills it without firing existing source triggers.
  return `ALTER TABLE ${table} ADD COLUMN openclaw_search_folded tsvector;
CREATE FUNCTION ${sync}() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  config regconfig := format('%I.%I', TG_TABLE_SCHEMA, '${searchConfig}')::regconfig;
  words text := (SELECT ${postgresSearchFoldExpression} FROM (VALUES (${split})) AS fold_input(value));
BEGIN
  ${params.transcript ? transcriptVectorAssignment("openclaw_search_folded") : "NEW.openclaw_search_folded := to_tsvector(config, words);"}
  RETURN NEW;
END $$;
CREATE TRIGGER ${sync} BEFORE INSERT OR UPDATE OF ${field}, openclaw_search_folded ON ${table} FOR EACH ROW EXECUTE FUNCTION ${sync}();
UPDATE ${table} SET openclaw_search_folded = NULL;
CREATE INDEX ${index} ON ${table} USING gin(openclaw_search_folded);`;
}

/** The index vector expression; `config` and `field` are already-rendered SQL. */
export function postgresSearchVectorSql(
  config: string,
  field: string,
  textSearchVersion: 1 | 2 = 1,
): string {
  const words = textSearchVersion === 2 ? normalizedSearchWords(field) : `coalesce(${field}, '')`;
  return `to_tsvector(${config}::regconfig, ${words})`;
}
// Only the vector conversion may fail without rolling back the transcript write.
function transcriptVectorAssignment(column: "openclaw_search" | "openclaw_search_folded"): string {
  return `BEGIN
    NEW.${column} := to_tsvector(config, words);
  EXCEPTION WHEN program_limit_exceeded THEN
    NEW.${column} := NULL;
  END;`;
}
export const postgresTranscriptSearchFunctionSql = `CREATE OR REPLACE FUNCTION "session_transcript_fts_search_sync"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  config regconfig := format('%I.%I', TG_TABLE_SCHEMA, '${searchConfig}')::regconfig;
  words text := ${normalizedSearchWords('NEW."text"')};
BEGIN
  ${transcriptVectorAssignment("openclaw_search")}
  RETURN NEW;
END $$;`;
/**
 * Version 2 maintains the vector from a trigger instead of a generated column:
 * PostgreSQL 16 cannot change a generated expression in place, and dropping the
 * column would move its position out of the sealed catalog. The body resolves
 * the configuration from the trigger's own schema so it carries no namespace.
 */
export function postgresSearchTextTriggerSql(params: {
  table: string;
  field: string;
  sync: string;
  functionSql?: string;
}): string {
  const { table, field, sync } = params;
  const vector = postgresSearchVectorSql(
    `format('%I.%I', TG_TABLE_SCHEMA, '${searchConfig}')`,
    `NEW.${field}`,
    2,
  );
  const functionSql =
    params.functionSql ??
    `CREATE FUNCTION ${sync}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.openclaw_search := ${vector};
  RETURN NEW;
END $$;`;
  return `${functionSql}
CREATE TRIGGER ${sync} BEFORE INSERT OR UPDATE OF ${field} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${sync}();`;
}
/** Vector dimensions are rendered into DDL; every SQL builder checks them, not only admission. */
function postgresVectorDimensions(dimensions: unknown): number {
  if (
    typeof dimensions !== "number" ||
    !Number.isInteger(dimensions) ||
    dimensions < 1 ||
    dimensions > 16_000
  ) {
    throw new Error(
      "PostgreSQL vector capability unavailable: dimensions must be 1–16000; choose a supported embedding dimension and rebuild the derived index.",
    );
  }
  return dimensions;
}
const key: SqliteDatabaseFactKey<{ signature: string; vectorSearchVersion: 1 | 2 }[]> = {
  name: "database.postgres.search",
  schemaDependent: true,
};

/** Called only by store admission; query paths consume these retained facts. */
export function admitPostgresSearch(
  db: PostgresSqlConnection,
  schema: SearchSchema,
  namespace: string,
  vectorSearchVersion: 1 | 2 = 1,
): (() => void) | undefined {
  const signature = JSON.stringify(schema);
  const retained = getSqliteDatabaseAdmission(db, key);
  if (
    retained?.some(
      (fact) => fact.signature === signature && fact.vectorSearchVersion >= vectorSearchVersion,
    )
  ) {
    return undefined;
  }
  const required = new Set<string>();
  if (Object.keys(schema.text ?? {}).length) {
    required.add("unaccent");
  }
  if (Object.values(schema.text ?? {}).some((index) => index.postgres?.mode === "trigram")) {
    required.add("pg_trgm");
  }
  if (schema.mode !== "keyword-only" && Object.keys(schema.vector ?? {}).length) {
    required.add("vector");
  }
  for (const index of schema.mode === "keyword-only" ? [] : Object.values(schema.vector ?? {})) {
    postgresVectorDimensions(index.postgres?.dimensions);
  }
  const extensionSchema = schema.extensionSchema ?? "public";
  const rows = db
    .prepare(`SELECT a.name, e.extname, e.extversion, n.nspname FROM pg_catalog.pg_available_extensions a
    LEFT JOIN pg_catalog.pg_extension e ON e.extname = a.name
    LEFT JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
    WHERE a.name IN ('unaccent', 'pg_trgm', 'vector')`)
    .all();
  for (const name of required) {
    const found = rows.find((row) => row.name === name);
    if (!found?.extname || found.nspname !== extensionSchema) {
      const action = !found
        ? `Install the server extension package for ${name}, then have a database administrator run`
        : found.extname
          ? `Configure the store's extensionSchema as ${String(found.nspname)}, or have a database administrator relocate the extension; installation SQL is`
          : "Have a database administrator run";
      throw new DatabaseSearchCapabilityUnavailableError(
        name === "vector" ? "vector" : "fullText",
        `PostgreSQL ${name} capability unavailable. ${action}: CREATE EXTENSION IF NOT EXISTS ${pgSearchName(name)} WITH SCHEMA ${pgSearchName(extensionSchema)};${name === "vector" ? ' For keyword-only memory explicitly set memory.search.provider to "none".' : ""}`,
      );
    }
    if (name === "vector" && vectorSearchVersion === 2) {
      const version = /^(\d+)\.(\d+)/.exec(String(found.extversion));
      if (!version || (Number(version[1]) === 0 && Number(version[2]) < 7)) {
        throw new DatabaseSearchCapabilityUnavailableError(
          "vector",
          "PostgreSQL binary vector search requires pgvector 0.7 or newer. Upgrade the server extension package, then have a database administrator run ALTER EXTENSION vector UPDATE before reopening the store.",
        );
      }
    }
  }
  const privilege = db
    .prepare(
      "SELECT coalesce(has_schema_privilege(to_regnamespace(?), 'CREATE'), has_database_privilege(current_database(), 'CREATE'))::int AS allowed",
    )
    .get(namespace);
  if (privilege?.allowed !== 1) {
    throw new Error(
      `PostgreSQL search capability unavailable: insufficient CREATE privilege. Have the database owner grant CREATE on schema ${pgSearchName(namespace)} (or on the database before initial admission).`,
    );
  }
  return () => publishPostgresSearch(db, schema, vectorSearchVersion);
}

export function publishPostgresSearch(
  db: PostgresSqlConnection,
  schema: SearchSchema,
  vectorSearchVersion: 1 | 2 = 1,
): void {
  const signature = JSON.stringify(schema);
  const retained = getSqliteDatabaseAdmission(db, key) ?? [];
  const previous = retained.find((fact) => fact.signature === signature);
  publishSqliteDatabaseAdmission(db, key, [
    ...retained.filter((fact) => fact.signature !== signature),
    {
      signature,
      vectorSearchVersion: previous?.vectorSearchVersion === 2 ? 2 : vectorSearchVersion,
    },
  ]);
}

export function assertPostgresSearchAdmitted(
  db: PostgresSqlConnection,
  schema: SearchSchema,
): void {
  if (
    !db.isOpen ||
    !getSqliteDatabaseAdmission(db, key)?.some((fact) => fact.signature === JSON.stringify(schema))
  ) {
    throw new DatabaseSearchCapabilityUnavailableError(
      schema.mode !== "keyword-only" && Object.keys(schema.vector ?? {}).length
        ? "vector"
        : "fullText",
      "PostgreSQL search requires matching store admission; reopen the store with its search schema.",
    );
  }
}

/** Canonical bytes remain binary64; the derived vector rounds once to float32. */
export function postgresVectorDecoderSql(
  extensionSchema: string,
  version: 1 | 2 = 1,
  replace = false,
): string {
  const ext = pgSearchName(extensionSchema);
  if (version === 1) {
    return `CREATE ${replace ? "OR REPLACE " : ""}FUNCTION openclaw_vector(bytes bytea, dimensions integer) RETURNS ${ext}.vector
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE vals real[] := '{}'; bits bigint; exponent integer; fraction double precision; value double precision;
BEGIN
  IF octet_length(bytes) <> dimensions * 8 THEN RAISE EXCEPTION 'embedding dimension mismatch; rebuild the derived vector index'; END IF;
  FOR i IN 0..dimensions-1 LOOP
    bits := 0;
    FOR j IN 0..7 LOOP bits := bits | (get_byte(bytes, i*8+j)::bigint << (j*8)); END LOOP;
    exponent := ((bits >> 52) & 2047)::integer;
    IF exponent = 2047 THEN RAISE EXCEPTION 'embedding must be finite'; END IF;
    fraction := (bits & 4503599627370495)::double precision / 4503599627370496;
    IF exponent < 873 OR (exponent = 873 AND fraction = 0) THEN value := 0;
    ELSE value := (1 + fraction) * power(2::double precision, exponent - 1023); END IF;
    IF bits < 0 THEN value := -value; END IF;
    vals := array_append(vals, value::real);
  END LOOP;
  RETURN vals::${ext}.vector;
END $$;`;
  }
  return `CREATE ${replace ? "OR REPLACE " : ""}FUNCTION openclaw_vector(bytes bytea, dimensions integer) RETURNS ${ext}.vector
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE vals double precision[]; first_nonfinite integer;
BEGIN
  IF octet_length(bytes) <> dimensions * 8 THEN RAISE EXCEPTION 'embedding dimension mismatch; rebuild the derived vector index'; END IF;
  -- Flatten TOAST once: repeated get_byte calls otherwise detoast the entire embedding.
  bytes := bytes || '\\x'::bytea;
  WITH bits AS MATERIALIZED (
    SELECT i,
      get_byte(bytes, i*8)::bigint |
      (get_byte(bytes, i*8+1)::bigint << 8) |
      (get_byte(bytes, i*8+2)::bigint << 16) |
      (get_byte(bytes, i*8+3)::bigint << 24) |
      (get_byte(bytes, i*8+4)::bigint << 32) |
      (get_byte(bytes, i*8+5)::bigint << 40) |
      (get_byte(bytes, i*8+6)::bigint << 48) |
      (get_byte(bytes, i*8+7)::bigint << 56) AS b
    FROM generate_series(0, dimensions-1) AS i
  ), parts AS (
    SELECT i, b, ((b >> 52) & 2047)::integer AS exponent,
      (b & 4503599627370495)::double precision / 4503599627370496 AS fraction
    FROM bits
  )
  SELECT coalesce(array_agg(
    CASE WHEN b < 0 THEN -1::double precision ELSE 1::double precision END *
    CASE WHEN exponent = 2047 OR exponent < 873 OR (exponent = 873 AND fraction = 0)
      THEN 0::double precision
      ELSE (1 + fraction) * power(2::double precision, exponent - 1023)
    END ORDER BY i
  ), ARRAY[]::double precision[]), min(i) FILTER (WHERE exponent = 2047)
  INTO vals, first_nonfinite FROM parts;
  IF first_nonfinite IS NOT NULL THEN
    -- Preserve the old left-to-right overflow versus nonfinite error precedence.
    PERFORM vals[1:first_nonfinite]::real[];
    RAISE EXCEPTION 'embedding must be finite';
  END IF;
  RETURN vals::real[]::${ext}.vector;
END $$;`;
}

/** Deterministic derived DDL joins the store's generated DDL hash and exact catalog seal. */
export function postgresSearchSql(
  schema: SearchSchema,
  namespace: string,
  shared: { text?: boolean; vector?: boolean } = {},
  decoderVersion: 1 | 2 = 1,
  vectorSearchVersion: 1 | 2 = 1,
  textSearchVersion: PostgresTextSearchVersion = 1,
  builtinAgentVersion = 0,
): string {
  const ext = pgSearchName(schema.extensionSchema ?? "public");
  const config = `${pgSearchName(namespace)}.${pgSearchName(searchConfig)}`;
  const configLiteral = `'${config.replaceAll("'", "''")}'`;
  const statements: string[] = [];
  if (Object.keys(schema.text ?? {}).length && !shared.text) {
    statements.push(`CREATE TEXT SEARCH CONFIGURATION ${config} (COPY = pg_catalog.simple);
ALTER TEXT SEARCH CONFIGURATION ${config} ALTER MAPPING FOR hword, hword_part, word, numword, numhword, hword_numpart WITH ${ext}.unaccent, pg_catalog.simple;`);
    if (textSearchVersion === 3) {
      statements.push(postgresSearchFoldMapSql());
    }
  }
  for (const index of Object.values(schema.text ?? {})) {
    if (!index.postgres || index.fields.length !== 1) {
      throw new Error("PostgreSQL text index requires one field and a declared source identity");
    }
    const table = pgSearchName(index.table),
      field = pgSearchName(index.fields[0]!);
    const keepOversizedTranscript =
      builtinAgentVersion >= AGENT_TRANSCRIPT_SEARCH_OVERFLOW_SCHEMA_VERSION &&
      index.table === "session_transcript_fts";
    if (textSearchVersion !== 1) {
      const trigger = postgresSearchTextTriggerSql({
        table,
        field,
        sync: pgSearchName(`${index.table}_search_sync`),
        functionSql: keepOversizedTranscript ? postgresTranscriptSearchFunctionSql : undefined,
      });
      // A port copies rows before installing the index. Fire the same safe trigger for those rows.
      const backfill = keepOversizedTranscript
        ? `${field} = ${field}`
        : `openclaw_search = ${postgresSearchVectorSql(configLiteral, field, 2)}`;
      statements.push(`ALTER TABLE ${table} ADD COLUMN openclaw_search tsvector;
${trigger}
UPDATE ${table} SET ${backfill};`);
    } else {
      statements.push(
        `ALTER TABLE ${table} ADD COLUMN openclaw_search tsvector GENERATED ALWAYS AS (${postgresSearchVectorSql(configLiteral, field)}) STORED;`,
      );
    }
    statements.push(
      `CREATE INDEX ${pgSearchName(`${index.table}_search_gin`)} ON ${table} USING gin(openclaw_search);`,
    );
    if (textSearchVersion === 3) {
      statements.push(
        postgresSearchFoldStorageSql({
          table,
          field,
          sync: pgSearchName(`${index.table}_fold_sync`),
          index: pgSearchName(`${index.table}_fold_gin`),
          transcript: keepOversizedTranscript,
        }),
      );
    }
    if (index.postgres.mode === "trigram") {
      statements.push(
        `CREATE INDEX ${pgSearchName(`${index.table}_trgm_gin`)} ON ${table} USING gin(${field} ${ext}.gin_trgm_ops);`,
      );
    }
  }
  if (schema.mode === "keyword-only") {
    return statements.join("\n");
  }
  if (Object.keys(schema.vector ?? {}).length && !shared.vector) {
    statements.push(postgresVectorDecoderSql(schema.extensionSchema ?? "public", decoderVersion));
  }
  for (const index of Object.values(schema.vector ?? {})) {
    const source = index.postgres;
    if (!source) {
      throw new Error("PostgreSQL vector index requires a canonical embedding source");
    }
    const table = pgSearchName(index.table),
      owner = pgSearchName(source.source),
      id = pgSearchName(source.key),
      embedding = pgSearchName(source.embedding),
      dimensions = postgresVectorDimensions(source.dimensions);
    // Empty canonical bytes mean a text-only row, including NOT NULL source columns.
    const project = `INSERT INTO ${table}(id, embedding) SELECT ${id}, openclaw_vector(${embedding}, ${dimensions}) FROM ${owner} WHERE octet_length(${embedding}) > 0`;
    const bits =
      vectorSearchVersion === 2
        ? `, embedding_bits bit(${dimensions}) GENERATED ALWAYS AS (CASE WHEN ${ext}.vector_norm(embedding) > 0 THEN ${ext}.binary_quantize(embedding)::bit(${dimensions}) ELSE NULL END) STORED`
        : "";
    statements.push(`CREATE TABLE ${table} (id TEXT PRIMARY KEY REFERENCES ${owner}(${id}) ON UPDATE CASCADE ON DELETE CASCADE, embedding ${ext}.vector(${dimensions}) NOT NULL${bits});
CREATE FUNCTION ${pgSearchName(`${index.table}_sync`)}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.${embedding} IS NOT DISTINCT FROM NEW.${embedding} THEN RETURN NEW; END IF;
  IF octet_length(NEW.${embedding}) > 0 THEN
    INSERT INTO ${table}(id, embedding) VALUES (NEW.${id}, openclaw_vector(NEW.${embedding}, ${dimensions}))
    ON CONFLICT (id) DO UPDATE SET embedding = EXCLUDED.embedding;
  ELSE
    DELETE FROM ${table} WHERE id = NEW.${id};
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ${pgSearchName(`${index.table}_sync`)} AFTER INSERT OR UPDATE OF ${embedding} ON ${owner} FOR EACH ROW EXECUTE FUNCTION ${pgSearchName(`${index.table}_sync`)}();
${project};`);
  }
  return statements.join("\n");
}

export function rebuildPostgresSearch(
  db: PostgresSqlConnection,
  schema: SearchSchema,
  textSearchVersion?: PostgresTextSearchVersion,
): void {
  assertPostgresSearchAdmitted(db, schema);
  if (!db.isTransaction) {
    throw new Error("Search rebuild requires the owner's transaction");
  }
  db.runTransaction(
    () => {
      for (const index of Object.values(schema.text ?? {})) {
        db.exec(`REINDEX INDEX ${pgSearchName(`${index.table}_search_gin`)}`);
        if (textSearchVersion === 3) {
          db.exec(`REINDEX INDEX ${pgSearchName(`${index.table}_fold_gin`)}`);
        }
        if (index.postgres?.mode === "trigram") {
          db.exec(`REINDEX INDEX ${pgSearchName(`${index.table}_trgm_gin`)}`);
        }
      }
      if (schema.mode === "keyword-only") {
        return;
      }
      for (const index of Object.values(schema.vector ?? {})) {
        const source = index.postgres!;
        db.exec(
          `DELETE FROM ${pgSearchName(index.table)}; INSERT INTO ${pgSearchName(index.table)}(id, embedding) SELECT ${pgSearchName(source.key)}, openclaw_vector(${pgSearchName(source.embedding)}, ${source.dimensions}) FROM ${pgSearchName(source.source)} WHERE octet_length(${pgSearchName(source.embedding)}) > 0`,
        );
      }
    },
    { maintenance: true },
  );
}
