// Topics of a post, worked out on this server with no AI call.
//
// The feed needs to know what a post is about to match it with what a person
// likes. The AI tagger (services/aiCategorizationService.js) writes free words
// such as "web development" or "snacks", and is often unavailable, which
// leaves most posts with no tags at all. This module maps a post's caption,
// hashtags and AI tags onto one fixed list of topics, in English, Bangla and
// Bangla written in English letters.

// `words`: single words, matched as whole words (a plural "s" is allowed).
// `phrases`: several words in a row. `bn`: Bangla words and phrases.
const TOPIC_DEFS = [
    {
        key: 'sports',
        label: 'Sports',
        words: 'cricket football soccer fifa ipl bpl worldcup wicket batsman bowler odi t20 messi ronaldo neymar mbappe shakib tamim mushfiqur badminton tennis kabaddi olympics tournament stadium sport athlete hockey volleyball basketball barcelona khela kheladhula',
        phrases: ['world cup', 'premier league', 'champions league', 'real madrid'],
        bn: ['ক্রিকেট', 'ক্রিকেটার', 'ফুটবল', 'ফুটবলার', 'খেলা', 'খেলাধুলা', 'খেলোয়াড়', 'ম্যাচ', 'বিশ্বকাপ', 'উইকেট', 'টুর্নামেন্ট', 'মেসি', 'রোনালদো', 'নেইমার', 'সাকিব', 'তামিম', 'মুশফিক', 'ব্যাডমিন্টন', 'স্টেডিয়াম', 'অলিম্পিক', 'হকি', 'কাবাডি'],
    },
    {
        key: 'technology',
        label: 'Technology',
        words: 'technology tech software hardware app android ios iphone smartphone laptop computer pc ai chatgpt coding programming programmer developer javascript python nodejs website wordpress internet wifi gadget robot robotics cybersecurity hacking hacker linux google microsoft samsung xiaomi database api github opensource',
        phrases: ['artificial intelligence', 'web design', 'web development', 'machine learning', 'open source'],
        bn: ['প্রযুক্তি', 'টেকনোলজি', 'সফটওয়্যার', 'অ্যাপ', 'মোবাইল', 'স্মার্টফোন', 'ল্যাপটপ', 'কম্পিউটার', 'ইন্টারনেট', 'প্রোগ্রামিং', 'কোডিং', 'ওয়েবসাইট', 'রোবট', 'কৃত্রিম বুদ্ধিমত্তা', 'এআই', 'গ্যাজেট', 'ডেভেলপার', 'হ্যাকিং'],
    },
    {
        key: 'music',
        label: 'Music',
        words: 'music song singer singing sing guitar piano concert album lyrics band melody playlist rap hiphop dj remix gaan rabindrasangeet nazrulgeeti baul spotify rave instrumental musician',
        phrases: ['hip hop', 'electronic music'],
        bn: ['গান', 'সঙ্গীত', 'সংগীত', 'গায়ক', 'গায়িকা', 'গিটার', 'কনসার্ট', 'অ্যালবাম', 'সুর', 'রবীন্দ্রসঙ্গীত', 'নজরুলগীতি', 'বাউল', 'ব্যান্ড', 'লিরিক্স'],
    },
    {
        key: 'entertainment',
        label: 'Movies and TV',
        words: 'movie film cinema drama natok series netflix actor actress celebrity bollywood hollywood dhallywood tollywood trailer episode tv television anime cartoon entertainment vlog youtuber reels',
        phrases: ['web series'],
        bn: ['সিনেমা', 'চলচ্চিত্র', 'নাটক', 'সিরিজ', 'অভিনেতা', 'অভিনেত্রী', 'নায়ক', 'নায়িকা', 'ট্রেলার', 'বিনোদন', 'তারকা', 'কার্টুন', 'অ্যানিমে', 'ভ্লগ'],
    },
    {
        key: 'humor',
        label: 'Funny',
        words: 'funny joke meme humor humour comedy lol lmao rofl haha hahaha prank moja troll sarcasm roast',
        phrases: [],
        bn: ['হাসি', 'মজা', 'মজার', 'কৌতুক', 'জোকস', 'মিম', 'ফানি', 'হাহা', 'হাহাহা', 'ট্রল', 'রম্য'],
    },
    {
        key: 'food',
        label: 'Food',
        words: 'food foodie recipe cooking cook restaurant biryani biriyani kacchi pizza burger chicken beef tea coffee breakfast lunch dinner iftar sehri dessert cake mishti pitha fuchka chotpoti khichuri delicious yummy tasty snack dining cafe khabar ranna beverage kebab noodles mango fruit',
        phrases: ['street food'],
        bn: ['খাবার', 'রান্না', 'রেসিপি', 'রেস্টুরেন্ট', 'বিরিয়ানি', 'কাচ্চি', 'পিৎজা', 'বার্গার', 'চা', 'কফি', 'নাস্তা', 'ইফতার', 'সেহরি', 'মিষ্টি', 'পিঠা', 'ফুচকা', 'চটপটি', 'খিচুড়ি', 'সুস্বাদু', 'মজাদার', 'ভাত', 'মাছ', 'মাংস', 'কেক'],
    },
    {
        key: 'travel',
        label: 'Travel',
        words: 'travel traveling travelling traveler trip tour tourist tourism vacation holiday journey adventure beach resort hotel flight airport passport visa wanderlust coxsbazar sajek bandarban sundarban saintmartin kuakata rangamati vromon ghurte ghuraghuri roadtrip hiking trekking camping',
        phrases: ["cox's bazar", 'coxs bazar', 'saint martin', 'road trip'],
        bn: ['ভ্রমণ', 'ভ্রমন', 'ঘুরতে', 'ঘোরাঘুরি', 'ঘুরাঘুরি', 'ট্যুর', 'সফর', 'পর্যটন', 'পর্যটক', 'সমুদ্র', 'সৈকত', 'পাহাড়', 'কক্সবাজার', 'সাজেক', 'বান্দরবান', 'সুন্দরবন', 'সেন্টমার্টিন', 'কুয়াকাটা', 'রাঙামাটি', 'যাত্রা', 'রিসোর্ট', 'ছুটি', 'বেড়াতে', 'বেড়ানো'],
    },
    {
        key: 'fashion',
        label: 'Fashion and beauty',
        words: 'fashion style stylish outfit ootd dress saree sari shari panjabi kurti lehenga makeup beauty skincare cosmetics hairstyle haircut mehndi mehendi henna jewelry jewellery clothing clothes shopping boutique modeling salon parlour lipstick perfume sneakers shoes',
        phrases: [],
        bn: ['ফ্যাশন', 'স্টাইল', 'পোশাক', 'শাড়ি', 'পাঞ্জাবি', 'কুর্তি', 'লেহেঙ্গা', 'মেকআপ', 'সাজ', 'সাজগোজ', 'রূপচর্চা', 'মেহেদি', 'গহনা', 'জামা', 'শপিং', 'কেনাকাটা', 'লিপস্টিক', 'পারফিউম'],
    },
    {
        key: 'health',
        label: 'Health and fitness',
        words: 'health healthy fitness gym workout exercise yoga diet nutrition weightloss running jogging marathon doctor hospital medicine medical disease covid corona vaccine dengue diabetes cancer wellness meditation protein bodybuilding',
        phrases: ['weight loss', 'mental health', 'blood pressure'],
        bn: ['স্বাস্থ্য', 'সুস্থ', 'ফিটনেস', 'জিম', 'ব্যায়াম', 'যোগব্যায়াম', 'ডায়েট', 'পুষ্টি', 'ডাক্তার', 'চিকিৎসক', 'চিকিৎসা', 'হাসপাতাল', 'ঔষধ', 'ওষুধ', 'রোগ', 'অসুস্থ', 'জ্বর', 'ডেঙ্গু', 'করোনা', 'টিকা', 'ডায়াবেটিস', 'ক্যান্সার', 'মানসিক স্বাস্থ্য'],
    },
    {
        key: 'education',
        label: 'Education',
        words: 'education school college university varsity student teacher exam study studying learning learn tutorial course lesson scholarship admission ssc hsc bcs buet homework assignment lecture degree graduation convocation ielts gre language grammar terminology quiz knowledge',
        phrases: ['higher study'],
        bn: ['শিক্ষা', 'স্কুল', 'কলেজ', 'বিশ্ববিদ্যালয়', 'ভার্সিটি', 'ছাত্র', 'ছাত্রী', 'শিক্ষার্থী', 'শিক্ষক', 'শিক্ষিকা', 'পরীক্ষা', 'রেজাল্ট', 'ফলাফল', 'পড়াশোনা', 'পড়ালেখা', 'পড়াশুনা', 'ক্লাস', 'কোর্স', 'বৃত্তি', 'ভর্তি', 'এসএসসি', 'এইচএসসি', 'বিসিএস', 'বুয়েট', 'সমাবর্তন', 'জ্ঞান', 'কুইজ'],
    },
    {
        key: 'news',
        label: 'News and politics',
        words: 'news breaking politics political election vote government minister parliament protest strike hartal court police crime accident flood cyclone earthquake war economy inflation president bnp jamaat democracy corruption society journalism journalist headline',
        phrases: ['prime minister', 'awami league'],
        bn: ['সংবাদ', 'ব্রেকিং', 'রাজনীতি', 'রাজনৈতিক', 'নির্বাচন', 'ভোট', 'সরকার', 'মন্ত্রী', 'সংসদ', 'আন্দোলন', 'হরতাল', 'অবরোধ', 'আদালত', 'পুলিশ', 'অপরাধ', 'দুর্ঘটনা', 'বন্যা', 'ঘূর্ণিঝড়', 'ভূমিকম্প', 'যুদ্ধ', 'অর্থনীতি', 'প্রধানমন্ত্রী', 'রাষ্ট্রপতি', 'বিএনপি', 'আওয়ামী লীগ', 'জামায়াত', 'গণতন্ত্র', 'দুর্নীতি', 'সাংবাদিক', 'শিরোনাম'],
    },
    {
        key: 'religion',
        label: 'Faith',
        words: 'islam islamic muslim allah quran koran hadith hadis namaz salah salat prayer pray dua ramadan ramzan roza jummah jumma mosque masjid hajj umrah zakat sunnah prophet alhamdulillah subhanallah mashallah inshallah astaghfirullah bismillah ameen iman deen jannah puja durga hindu mandir temple church christian bible buddha buddhist god faith religion religious spiritual spirituality blessed',
        phrases: [],
        bn: ['ইসলাম', 'ইসলামিক', 'মুসলিম', 'মুসলমান', 'আল্লাহ', 'কুরআন', 'কোরআন', 'হাদিস', 'নামাজ', 'সালাত', 'দোয়া', 'দুআ', 'রমজান', 'রমযান', 'রোজা', 'জুমা', 'জুম্মা', 'মসজিদ', 'হজ', 'হজ্জ', 'ওমরাহ', 'যাকাত', 'সুন্নাহ', 'নবী', 'রাসূল', 'রাসুল', 'আলহামদুলিল্লাহ', 'সুবহানাল্লাহ', 'মাশাআল্লাহ', 'ইনশাআল্লাহ', 'আস্তাগফিরুল্লাহ', 'বিসমিল্লাহ', 'আমিন', 'ঈমান', 'জান্নাত', 'পূজা', 'পুজা', 'মন্দির', 'গির্জা', 'ধর্ম', 'ইবাদত', 'তওবা', 'মাগফিরাত', 'আখিরাত', 'মোনাজাত'],
    },
    {
        key: 'business',
        label: 'Business and work',
        words: 'business entrepreneur entrepreneurship startup marketing sales freelance freelancing freelancer fiverr upwork job career office work salary income earn earning money investment invest stock crypto bitcoin trading bank loan finance financial profit customer client company brand ecommerce shop store discount offer advertising interview cv resume hiring vacancy taka',
        phrases: ['e-commerce', 'freelance services'],
        bn: ['ব্যবসা', 'ব্যবসায়ী', 'উদ্যোক্তা', 'মার্কেটিং', 'ফ্রিল্যান্সিং', 'ফ্রিল্যান্সার', 'চাকরি', 'চাকুরি', 'ক্যারিয়ার', 'অফিস', 'বেতন', 'ইনকাম', 'টাকা', 'বিনিয়োগ', 'শেয়ার বাজার', 'ব্যাংক', 'লোন', 'ঋণ', 'কাস্টমার', 'ক্রেতা', 'কোম্পানি', 'ব্র্যান্ড', 'দোকান', 'অর্ডার', 'ডিসকাউন্ট', 'অফার', 'বিজ্ঞাপন', 'নিয়োগ'],
    },
    {
        key: 'gaming',
        label: 'Gaming',
        words: 'gaming gamer game pubg freefire fortnite minecraft valorant playstation ps5 ps4 xbox nintendo esports ludo chess carrom carom callbreak twitch gameplay gta',
        phrases: ['free fire', 'call of duty', 'e-sports', 'chor police', 'call break', '8 ball pool'],
        bn: ['গেম', 'গেমস', 'গেমিং', 'গেমার', 'পাবজি', 'ফ্রি ফায়ার', 'লুডু', 'লুডো', 'দাবা', 'ক্যারম', 'ক্যারাম', 'চোর পুলিশ', 'কল ব্রেক', 'কলব্রেক', 'ভিডিও গেম'],
    },
    {
        key: 'art',
        label: 'Art and photography',
        words: 'art artist artwork drawing painting sketch illustration design designer graphic photography photographer photoshoot portrait camera canvas craft handmade calligraphy sculpture creative creativity aesthetic doodle culture cultural heritage tradition',
        phrases: ['digital art'],
        bn: ['শিল্প', 'শিল্পী', 'চিত্র', 'চিত্রকর্ম', 'আঁকা', 'পেইন্টিং', 'স্কেচ', 'ড্রয়িং', 'ডিজাইন', 'ফটোগ্রাফি', 'ফটোগ্রাফার', 'ফটোশুট', 'ক্যামেরা', 'হস্তশিল্প', 'ক্যালিগ্রাফি', 'সৃজনশীল', 'আলোকচিত্র', 'সংস্কৃতি', 'ঐতিহ্য'],
    },
    {
        key: 'nature',
        label: 'Nature and animals',
        words: 'nature sunset sunrise sky clouds rain rainy monsoon flower garden gardening tree forest river lake wildlife animal pet cat dog bird kitten puppy environment climate outdoors weather winter spring autumn moon ocean waterfall landscape scenery',
        phrases: [],
        bn: ['প্রকৃতি', 'প্রাকৃতিক', 'সূর্যাস্ত', 'সূর্যোদয়', 'আকাশ', 'মেঘ', 'বৃষ্টি', 'বর্ষা', 'ফুল', 'বাগান', 'গাছ', 'বন', 'নদী', 'হ্রদ', 'বন্যপ্রাণী', 'পশু', 'পাখি', 'বিড়াল', 'কুকুর', 'পোষা', 'পরিবেশ', 'জলবায়ু', 'আবহাওয়া', 'শীত', 'বসন্ত', 'শরৎ', 'চাঁদ', 'ঝর্ণা', 'ঝরনা', 'গ্রাম', 'সবুজ', 'কুয়াশা', 'গোলাপ'],
    },
    {
        key: 'family',
        label: 'Family and friends',
        words: 'family mom mother dad father parents brother sister son daughter baby kids children husband wife married relationship romance romantic friend friendship bestie bestfriend girlfriend boyfriend couple valentine memories bondhu abbu ammu bhalobasha valobasha',
        phrases: ['best friend'],
        bn: ['পরিবার', 'মা', 'মায়ের', 'বাবা', 'বাবার', 'আব্বু', 'আম্মু', 'বোন', 'সন্তান', 'স্বামী', 'স্ত্রী', 'ভালোবাসা', 'ভালবাসা', 'প্রেম', 'সম্পর্ক', 'বন্ধু', 'বন্ধুত্ব', 'বান্ধবী', 'দোস্ত', 'স্মৃতি'],
    },
    {
        key: 'motivation',
        label: 'Motivation',
        words: 'motivation motivational motivated inspiration inspirational inspire inspired quote success successful dream goals hardwork mindset positivity positive confidence discipline selfimprovement wisdom mindfulness gratitude grateful patience hope struggle',
        phrases: ['hard work', 'never give up', 'self improvement', 'life lesson'],
        bn: ['অনুপ্রেরণা', 'প্রেরণা', 'মোটিভেশন', 'উক্তি', 'বাণী', 'সফলতা', 'সাফল্য', 'সফল', 'স্বপ্ন', 'লক্ষ্য', 'পরিশ্রম', 'আত্মবিশ্বাস', 'ধৈর্য', 'আশা', 'জীবনের শিক্ষা', 'ইতিবাচক', 'কৃতজ্ঞতা', 'সংগ্রাম', 'চেষ্টা'],
    },
    {
        key: 'books',
        label: 'Books and poetry',
        words: 'book reading reader novel story poem poetry poet author writer writing literature library bookworm kobita golpo uponnash humayun rabindranath nazrul boimela',
        phrases: ['book fair'],
        bn: ['বই', 'কবিতা', 'কবি', 'গল্প', 'উপন্যাস', 'সাহিত্য', 'লেখক', 'লেখিকা', 'পাঠক', 'লাইব্রেরি', 'গ্রন্থাগার', 'বইমেলা', 'রবীন্দ্রনাথ', 'নজরুল', 'হুমায়ূন', 'হুমায়ুন', 'ছড়া', 'প্রবন্ধ'],
    },
    {
        key: 'science',
        label: 'Science',
        words: 'science scientific scientist physics chemistry biology math mathematics space nasa astronomy planet galaxy universe research experiment discovery invention quantum rocket satellite dna evolution',
        phrases: [],
        bn: ['বিজ্ঞান', 'বিজ্ঞানী', 'পদার্থবিজ্ঞান', 'রসায়ন', 'জীববিজ্ঞান', 'গণিত', 'মহাকাশ', 'নাসা', 'গ্রহ', 'গ্যালাক্সি', 'মহাবিশ্ব', 'গবেষণা', 'আবিষ্কার', 'রকেট', 'স্যাটেলাইট'],
    },
    {
        key: 'vehicles',
        label: 'Cars and bikes',
        words: 'car bike biker motorcycle motorbike scooter cycling bicycle ride rider driving engine toyota honda yamaha suzuki bmw tesla mercedes pulsar automobile vehicle truck',
        phrases: ['test drive'],
        bn: ['গাড়ি', 'বাইক', 'মোটরসাইকেল', 'সাইকেল', 'রাইড', 'রাইডার', 'ড্রাইভিং', 'ইঞ্জিন', 'টয়োটা', 'হোন্ডা', 'ইয়ামাহা', 'স্কুটার'],
    },
    {
        key: 'celebration',
        label: 'Celebrations',
        words: 'birthday bday anniversary wedding party celebration celebrate celebrating congratulations congrats festival eid boishakh christmas holud picnic reunion gift surprise',
        phrases: ['happy birthday', 'eid mubarak', 'pohela boishakh', 'new year', 'gaye holud'],
        bn: ['জন্মদিন', 'বার্ষিকী', 'বিবাহ', 'বিয়ে', 'বিয়ের', 'পার্টি', 'উদযাপন', 'অভিনন্দন', 'উৎসব', 'ঈদ', 'ঈদের', 'ঈদ মোবারক', 'পহেলা বৈশাখ', 'বৈশাখ', 'নববর্ষ', 'গায়ে হলুদ', 'পিকনিক', 'পুনর্মিলনী', 'উপহার', 'শুভেচ্ছা'],
    },
    {
        key: 'daily',
        label: 'Daily life',
        words: 'lifestyle daily routine selfie mood weekend vibes chill relax relaxing personal social casual leisure thoughts random hangout adda emotions',
        phrases: ['good morning', 'good night', 'good evening', 'good afternoon', 'shuvo sokal', 'shuvo ratri', 'social media', 'day out'],
        bn: ['শুভ সকাল', 'শুভ রাত্রি', 'শুভ সন্ধ্যা', 'শুভ দুপুর', 'শুভ বিকাল', 'সুপ্রভাত', 'শুভরাত্রি', 'সকাল', 'সন্ধ্যা', 'দিনলিপি', 'রুটিন', 'সেলফি', 'মুড', 'আড্ডা', 'অবসর', 'দিনকাল', 'মন খারাপ', 'মন ভালো', 'ভাবনা', 'অনুভূতি'],
    },
];

// Bangla letters arrive in two spellings (one letter, or letter + dot);
// NFC brings both to the same one.
const norm = (text) => String(text || '').normalize('NFC');
const BANGLA_WORD = /[\u0980-\u09FF]+/g;
const LATIN_WORD = /[a-z0-9]+(?:['’][a-z]+)?/g;
const ZERO_WIDTH = /[\u200b-\u200d\ufeff]/g;

const TOPIC_KEYS = TOPIC_DEFS.map((topic) => topic.key);
const LABELS = new Map(TOPIC_DEFS.map((topic) => [topic.key, topic.label]));
const ORDER = new Map(TOPIC_KEYS.map((key, index) => [key, index]));

const latinWords = new Map(); // word -> [topic keys]
const latinPhrases = []; // [phrase padded with spaces, key]
const banglaWords = new Map(); // word (with its allowed endings) -> [topic keys]
const banglaStems = new Map(); // first letters -> [[long word, key]]
const banglaPhrases = []; // [phrase, key]

const addTo = (map, word, key) => {
    if (!map.has(word)) map.set(word, []);
    if (!map.get(word).includes(key)) map.get(word).push(key);
};

// A short Bangla word is the start of many unrelated words ("চা" tea, "চাই"
// want, "চার" four; "হাসি" laugh, "হাসিনা" a name), so the shorter the word,
// the fewer endings it may carry. A long one may carry any short ending:
// "ক্রিকেট" also finds "ক্রিকেটারদের".
const SHORT_ENDINGS = ['ের', 'য়ের'].map(norm);
const MEDIUM_ENDINGS = [...SHORT_ENDINGS, ...['র', 'য়', 'তে', 'টা', 'টি', 'কে', 'ে', 'ও', 'ই', 'গুলো', 'টাই', 'েই', 'েও', 'রা', 'দের'].map(norm)];
const SHORT_MAX = 3;
const MEDIUM_MAX = 5;
const LONG_ENDING_MAX = 5;
const STEM_KEY = 3;

for (const topic of TOPIC_DEFS) {
    for (const word of topic.words.split(/\s+/).filter(Boolean)) addTo(latinWords, word, topic.key);
    for (const phrase of topic.phrases) latinPhrases.push([` ${phrase} `, topic.key]);
    for (const raw of topic.bn) {
        const word = norm(raw);
        if (word.includes(' ')) {
            banglaPhrases.push([word, topic.key]);
        } else {
            addTo(banglaWords, word, topic.key);
            if (word.length > MEDIUM_MAX) {
                const start = word.slice(0, STEM_KEY);
                if (!banglaStems.has(start)) banglaStems.set(start, []);
                banglaStems.get(start).push([word, topic.key]);
            } else {
                const endings = word.length <= SHORT_MAX ? SHORT_ENDINGS : MEDIUM_ENDINGS;
                endings.forEach((ending) => addTo(banglaWords, word + ending, topic.key));
            }
        }
    }
}

const WORD_POINTS = 1;
const PHRASE_POINTS = 1.5;
/** A hashtag or an AI tag says more about a post than one word of its caption. */
const TAG_FACTOR = 2;
const MAX_TOPICS = 3;

const addScores = (scores, text, factor) => {
    const clean = norm(text).replace(ZERO_WIDTH, '').toLowerCase();
    if (!clean.trim()) return;
    const add = (keys, points) => {
        for (const key of keys) scores.set(key, (scores.get(key) || 0) + points * factor);
    };

    const latin = clean.match(LATIN_WORD) || [];
    for (const token of latin) {
        const word = token.replace(/['’]s$/, '');
        const keys = latinWords.get(word) || (word.endsWith('s') && latinWords.get(word.slice(0, -1)));
        if (keys) add(keys, WORD_POINTS);
    }
    if (latin.length > 1) {
        const padded = ` ${clean.replace(/[^a-z0-9'’-]+/g, ' ')} `;
        for (const [phrase, key] of latinPhrases) if (padded.includes(phrase)) add([key], PHRASE_POINTS);
    }

    const bangla = clean.match(BANGLA_WORD) || [];
    for (const word of bangla) {
        const exact = banglaWords.get(word);
        if (exact) {
            add(exact, WORD_POINTS);
            continue;
        }
        const stems = word.length > MEDIUM_MAX && banglaStems.get(word.slice(0, STEM_KEY));
        if (!stems) continue;
        for (const [stem, key] of stems) {
            if (word.length - stem.length <= LONG_ENDING_MAX && word.startsWith(stem)) {
                add([key], WORD_POINTS);
                break;
            }
        }
    }
    if (bangla.length > 1) {
        const joined = bangla.join(' ');
        for (const [phrase, key] of banglaPhrases) if (joined.includes(phrase)) add([key], PHRASE_POINTS);
    }
};

/**
 * Topics of a piece of content, strongest first (at most three keys).
 * `text` is free writing (caption, feeling, place, bio); `tags` are hashtags
 * and AI tags.
 */
const classify = ({ text = '', tags = [] } = {}) => {
    const scores = new Map();
    addScores(scores, text, 1);
    for (const tag of Array.isArray(tags) ? tags : []) {
        // "#CoxsBazar2025" and "web_development" read as words.
        addScores(scores, String(tag || '').replace(/[_#]+/g, ' '), TAG_FACTOR);
    }
    return [...scores.entries()]
        .filter(([, score]) => score >= WORD_POINTS)
        .sort((a, b) => b[1] - a[1] || ORDER.get(a[0]) - ORDER.get(b[0]))
        .slice(0, MAX_TOPICS)
        .map(([key]) => key);
};

const asList = (value) => (Array.isArray(value) ? value : []);

/** Topics of a post row (caption, feeling, place, hashtags, AI tags). */
const topicsOfPost = (post) => {
    if (!post) return [];
    const text = [post.caption, post.feelings, post.feeling, post.location]
        .filter((part) => typeof part === 'string' && part.trim())
        .join('\n');
    const ai = post.aiCategories ?? post.aiMetadata?.categories;
    return classify({ text, tags: [...asList(post.hashtags), ...asList(ai)] });
};

// The topic inside a sentence: "You like posts about movies and TV."
const ABOUT = {
    entertainment: 'movies and TV',
    humor: 'funny things',
    religion: 'faith',
};

const isTopic = (key) => LABELS.has(String(key));
const topicLabel = (key) => LABELS.get(String(key)) || '';
const topicAbout = (key) => ABOUT[key] || topicLabel(key).toLowerCase();
/** The fixed list, for the "Topics you like" picker. */
const topicList = () => TOPIC_DEFS.map(({ key, label }) => ({ key, label }));

module.exports = { classify, topicsOfPost, isTopic, topicLabel, topicAbout, topicList, TOPIC_KEYS };
