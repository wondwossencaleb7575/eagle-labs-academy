-- Eagle Labs Academy: the initial programs, general FAQs and the legal pages.
-- This is real configuration (the courses the academy offers), not demo data. Every value here is editable in the
-- administration dashboard; nothing about these courses is hard-coded in the application.
-- No cohorts are created: intake dates, capacity and location are set by an administrator when an intake is planned.
-- Amharic text should be reviewed by a native speaker before launch.

insert into academy.course_categories (slug, name_en, name_am, position) values
  ('programming',             'Programming',             'ፕሮግራሚንግ',       1),
  ('artificial-intelligence', 'Artificial Intelligence', 'አርቴፊሻል ኢንተለጀንስ', 2),
  ('web-development',         'Web Development',         'ዌብ ዴቨሎፕመንት',     3);

insert into academy.courses (slug, category_id, status, level, delivery_mode, duration_weeks, session_count, schedule_days, languages,
                             cover_image_url, is_featured, position, published_at) values
  ('python-programming', (select id from academy.course_categories where slug = 'programming'),
     'published', 'beginner', 'online', 4, 12, '{1,3,5}', '{en,am}', '/img/courses/python.svg', true, 1, now()),
  ('ai-mastery', (select id from academy.course_categories where slug = 'artificial-intelligence'),
     'published', 'beginner', 'in_person', 8, 24, '{1,3,5}', '{en,am}', '/img/courses/ai.svg', true, 2, now()),
  ('vip-web-development', (select id from academy.course_categories where slug = 'web-development'),
     'published', 'beginner', 'hybrid', null, null, '{2,4,6}', '{en,am}', '/img/courses/web.svg', true, 3, now());

-- Pricing: 1000 ETB per month; a two-month course paid in full up front is 1500 ETB.
insert into academy.course_price_plans (course_id, kind, amount, currency, months) values
  ((select id from academy.courses where slug = 'python-programming'),  'monthly',     1000, 'ETB', null),
  ((select id from academy.courses where slug = 'ai-mastery'),          'monthly',     1000, 'ETB', null),
  ((select id from academy.courses where slug = 'ai-mastery'),          'full_course', 1500, 'ETB', 2),
  ((select id from academy.courses where slug = 'vip-web-development'), 'monthly',     1000, 'ETB', null);

-- ---------------------------------------------------------------------------------------------------------------
-- Python Programming
-- ---------------------------------------------------------------------------------------------------------------
insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'en', 'Python Programming',
  $t$Write real Python from your very first session.$t$,
  $t$A live online course for complete beginners. Learn Python step by step through guided exercises and assignments, taught in English and Amharic.$t$,
  $t$Python is one of the most useful first programming languages: it is readable, widely used and practical from day one. In this course you learn it live with an instructor, three times a week, and practise every concept straight away.

Each session combines a short explanation with hands-on exercises. Between sessions you complete assignments that build on what you learned, so by the final week you are writing complete programs on your own.

Sessions are taught in English and Amharic.$t$,
  $t$Complete beginners. No previous programming experience is needed.$t$,
  $t$By the end you can write, run and debug small Python programs that solve everyday problems.$t$,
  $j$["Set up Python and run your first programs", "Work with variables, data types, input and output", "Make decisions with conditions and repeat work with loops", "Organise your code into functions", "Store and use data with lists and dictionaries", "Read error messages and fix your own bugs", "Build a small practical program from scratch"]$j$::jsonb,
  $j$["A laptop or desktop computer (Windows, macOS or Linux)", "A stable internet connection for the live sessions", "Basic computer skills: typing, files and folders"]$j$::jsonb
from academy.courses where slug = 'python-programming';

insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'am', 'የፓይተን ፕሮግራሚንግ',
  $t$ከመጀመሪያው ክፍለ ጊዜ ጀምሮ እውነተኛ የፓይተን ኮድ ይጻፉ።$t$,
  $t$ለሙሉ ጀማሪዎች የተዘጋጀ የቀጥታ ኦንላይን ኮርስ። በተመሩ ልምምዶችና የቤት ስራዎች ፓይተንን ደረጃ በደረጃ ይማሩ፤ ትምህርቱ በእንግሊዝኛና በአማርኛ ይሰጣል።$t$,
  $t$ፓይተን ለመጀመሪያ ጊዜ ፕሮግራሚንግ ለሚማሩ በጣም ጠቃሚ ቋንቋ ነው፤ ለማንበብ ቀላል፣ በስፋት የሚሰራበትና ከመጀመሪያው ቀን ጀምሮ ተግባራዊ ነው። በዚህ ኮርስ ከአሰልጣኝ ጋር በቀጥታ፣ በሳምንት ሶስት ጊዜ ይማራሉ፤ እያንዳንዱን ጽንሰ ሀሳብ ወዲያውኑ ይለማመዳሉ።

እያንዳንዱ ክፍለ ጊዜ አጭር ማብራሪያንና ተግባራዊ ልምምዶችን ያጣምራል። በክፍለ ጊዜዎች መካከል በተማሩት ላይ የሚገነቡ የቤት ስራዎችን ይሰራሉ፤ በመጨረሻው ሳምንት ሙሉ ፕሮግራሞችን በራስዎ ይጽፋሉ።

ትምህርቱ በእንግሊዝኛና በአማርኛ ይሰጣል።$t$,
  $t$ሙሉ ጀማሪዎች። ቀደም ያለ የፕሮግራሚንግ ልምድ አያስፈልግም።$t$,
  $t$በኮርሱ መጨረሻ የዕለት ተዕለት ችግሮችን የሚፈቱ ትናንሽ የፓይተን ፕሮግራሞችን መጻፍ፣ ማስኬድና ስህተቶቻቸውን ማረም ይችላሉ።$t$,
  $j$["ፓይተንን መጫንና የመጀመሪያ ፕሮግራሞችዎን ማስኬድ", "ከተለዋዋጮች፣ ከዳታ አይነቶች፣ ከግብዓትና ከውጤት ጋር መስራት", "በሁኔታዎች ውሳኔ መስጠትና በሉፖች ስራን መድገም", "ኮድዎን በፋንክሽኖች ማደራጀት", "ዳታን በሊስቶችና በዲክሽነሪዎች ማስቀመጥና መጠቀም", "የስህተት መልዕክቶችን ማንበብና የራስዎን ስህተቶች ማረም", "ትንሽ ተግባራዊ ፕሮግራም ከባዶ መገንባት"]$j$::jsonb,
  $j$["ላፕቶፕ ወይም ዴስክቶፕ ኮምፒውተር (Windows፣ macOS ወይም Linux)", "ለቀጥታ ክፍለ ጊዜዎች የተረጋጋ የኢንተርኔት ግንኙነት", "መሰረታዊ የኮምፒውተር ክህሎት፦ መተየብ፣ ፋይሎችና ፎልደሮች"]$j$::jsonb
from academy.courses where slug = 'python-programming';

insert into academy.course_modules (course_id, position, title_en, title_am, summary_en, summary_am)
select c.id, m.position, m.title_en, m.title_am, m.summary_en, m.summary_am
from academy.courses c, (values
  (1, 'Week 1: Getting started', 'ሳምንት 1፦ መጀመር',
      'Installing Python, running programs, variables, data types, input and output.',
      'ፓይተንን መጫን፣ ፕሮግራሞችን ማስኬድ፣ ተለዋዋጮች፣ የዳታ አይነቶች፣ ግብዓትና ውጤት።'),
  (2, 'Week 2: Decisions and loops', 'ሳምንት 2፦ ውሳኔዎችና ሉፖች',
      'Comparisons, if / elif / else, while and for loops, with practical exercises.',
      'ንጽጽሮች፣ if / elif / else፣ while እና for ሉፖች ከተግባራዊ ልምምዶች ጋር።'),
  (3, 'Week 3: Functions and collections', 'ሳምንት 3፦ ፋንክሽኖችና ስብስቦች',
      'Writing your own functions, lists, dictionaries and working with groups of data.',
      'የራስዎን ፋንክሽኖች መጻፍ፣ ሊስቶች፣ ዲክሽነሪዎችና የዳታ ስብስቦችን መጠቀም።'),
  (4, 'Week 4: Building real programs', 'ሳምንት 4፦ እውነተኛ ፕሮግራሞችን መገንባት',
      'Handling errors, reading and writing files, and a small final program.',
      'ስህተቶችን ማስተናገድ፣ ፋይሎችን ማንበብና መጻፍ፣ እና ትንሽ የመጨረሻ ፕሮግራም።')
) as m(position, title_en, title_am, summary_en, summary_am)
where c.slug = 'python-programming';

-- ---------------------------------------------------------------------------------------------------------------
-- AI Mastery
-- ---------------------------------------------------------------------------------------------------------------
insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'en', 'AI Mastery',
  $t$Use AI with confidence in your studies, your work and your business.$t$,
  $t$An eight-week, in-person course for complete beginners: 24 sessions covering AI fundamentals, productivity, creativity, business applications, coding assistance and automation.$t$,
  $t$Artificial intelligence tools are changing how people study, work and run businesses. This course teaches you how they work, what they are good at, where they fail, and how to use them responsibly to get real results.

You meet in person three times a week for eight weeks. Every session is practical: you use AI tools on real tasks, from writing and research to planning, simple coding help and automating repetitive work.

No technical background is required. You finish with workflows you can apply straight away in your studies, your job or your business.$t$,
  $t$Complete beginners: students, professionals and business owners who want to use AI effectively. No technical background is needed.$t$,
  $t$You will understand how modern AI tools work, use them confidently for everyday tasks, and build simple AI-assisted workflows and automations.$t$,
  $j$["Understand what AI is, how today's tools work and where their limits are", "Write clear prompts that produce useful, reliable results", "Use AI to plan, write, research and study faster", "Create images, presentations and other content with AI tools", "Apply AI to business tasks such as marketing, customer communication and analysis", "Use AI as a coding assistant, even as a beginner", "Automate repetitive tasks by connecting tools together", "Use AI responsibly: check facts, protect privacy and avoid common mistakes"]$j$::jsonb,
  $j$["No previous AI or programming experience needed", "Basic computer and internet skills"]$j$::jsonb
from academy.courses where slug = 'ai-mastery';

insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'am', 'AI ማስተሪ',
  $t$AIን በትምህርትዎ፣ በስራዎና በንግድዎ በልበ ሙሉነት ይጠቀሙ።$t$,
  $t$ለሙሉ ጀማሪዎች የተዘጋጀ የስምንት ሳምንት በአካል የሚሰጥ ኮርስ፤ 24 ክፍለ ጊዜዎች፦ የAI መሰረታዊ ጽንሰ ሀሳቦች፣ ምርታማነት፣ ፈጠራ፣ የንግድ አተገባበር፣ የኮዲንግ እገዛና አውቶሜሽን።$t$,
  $t$የAI መሳሪያዎች ሰዎች የሚማሩበትን፣ የሚሰሩበትንና ንግድ የሚመሩበትን መንገድ እየቀየሩ ነው። ይህ ኮርስ እንዴት እንደሚሰሩ፣ በምን ጥሩ እንደሆኑ፣ የት እንደሚሳሳቱ እና እውነተኛ ውጤት ለማግኘት በኃላፊነት እንዴት መጠቀም እንደሚቻል ያስተምራል።

ለስምንት ሳምንታት በሳምንት ሶስት ጊዜ በአካል ይገናኛሉ። እያንዳንዱ ክፍለ ጊዜ ተግባራዊ ነው፤ ከጽሑፍና ጥናት እስከ እቅድ፣ ቀላል የኮዲንግ እገዛና ተደጋጋሚ ስራዎችን አውቶሜት ማድረግ ድረስ AIን በእውነተኛ ስራዎች ላይ ይጠቀማሉ።

ቴክኒካዊ ዳራ አያስፈልግም። ኮርሱን ሲጨርሱ በትምህርትዎ፣ በስራዎ ወይም በንግድዎ ወዲያውኑ ሊተገብሯቸው የሚችሉ የስራ ሂደቶች ይኖሩዎታል።$t$,
  $t$ሙሉ ጀማሪዎች፦ AIን በአግባቡ መጠቀም የሚፈልጉ ተማሪዎች፣ ባለሙያዎችና የንግድ ባለቤቶች። ቴክኒካዊ ዳራ አያስፈልግም።$t$,
  $t$ዘመናዊ የAI መሳሪያዎች እንዴት እንደሚሰሩ ይረዳሉ፣ ለዕለት ተዕለት ስራዎች በልበ ሙሉነት ይጠቀማሉ፣ እንዲሁም ቀላል በAI የታገዙ የስራ ሂደቶችንና አውቶሜሽኖችን ይገነባሉ።$t$,
  $j$["AI ምን እንደሆነ፣ የዛሬ መሳሪያዎች እንዴት እንደሚሰሩና ገደባቸውን መረዳት", "ጠቃሚና አስተማማኝ ውጤት የሚሰጡ ግልጽ ፕሮምፕቶችን መጻፍ", "በAI በመታገዝ በፍጥነት ማቀድ፣ መጻፍ፣ ማጥናትና መማር", "በAI መሳሪያዎች ምስሎችን፣ ፕሬዘንቴሽኖችንና ሌሎች ይዘቶችን መፍጠር", "AIን እንደ ማርኬቲንግ፣ የደንበኛ ግንኙነትና ትንተና ባሉ የንግድ ስራዎች ላይ መተግበር", "ጀማሪ ሆነውም AIን እንደ ኮዲንግ ረዳት መጠቀም", "መሳሪያዎችን በማገናኘት ተደጋጋሚ ስራዎችን አውቶሜት ማድረግ", "AIን በኃላፊነት መጠቀም፦ እውነታን ማረጋገጥ፣ ግላዊነትን መጠበቅና የተለመዱ ስህተቶችን ማስወገድ"]$j$::jsonb,
  $j$["ቀደም ያለ የAI ወይም የፕሮግራሚንግ ልምድ አያስፈልግም", "መሰረታዊ የኮምፒውተርና የኢንተርኔት ክህሎት"]$j$::jsonb
from academy.courses where slug = 'ai-mastery';

insert into academy.course_modules (course_id, position, title_en, title_am, summary_en, summary_am)
select c.id, m.position, m.title_en, m.title_am, m.summary_en, m.summary_am
from academy.courses c, (values
  (1, 'Week 1: AI fundamentals', 'ሳምንት 1፦ የAI መሰረታዊ ጽንሰ ሀሳቦች',
      'What AI is, how large language models work, their strengths, their limits and safe use.',
      'AI ምንድነው፣ ትላልቅ የቋንቋ ሞዴሎች እንዴት ይሰራሉ፣ ጥንካሬዎቻቸው፣ ገደቦቻቸውና ደህንነቱ የተጠበቀ አጠቃቀም።'),
  (2, 'Week 2: Prompting that works', 'ሳምንት 2፦ ውጤታማ ፕሮምፕቲንግ',
      'Writing clear instructions, giving context, iterating and checking results.',
      'ግልጽ መመሪያዎችን መጻፍ፣ አውድ መስጠት፣ ደጋግሞ ማሻሻልና ውጤቶችን ማረጋገጥ።'),
  (3, 'Week 3: Productivity', 'ሳምንት 3፦ ምርታማነት',
      'Research, writing, summarising, planning and studying with AI.',
      'በAI ጥናት፣ ጽሑፍ፣ ማጠቃለል፣ እቅድ ማውጣትና መማር።'),
  (4, 'Week 4: Creativity', 'ሳምንት 4፦ ፈጠራ',
      'Images, design ideas, presentations and content creation.',
      'ምስሎች፣ የዲዛይን ሀሳቦች፣ ፕሬዘንቴሽኖችና የይዘት ፈጠራ።'),
  (5, 'Week 5: AI for business', 'ሳምንት 5፦ AI ለንግድ',
      'Marketing, customer communication, documents and simple analysis.',
      'ማርኬቲንግ፣ የደንበኛ ግንኙነት፣ ሰነዶችና ቀላል ትንተና።'),
  (6, 'Week 6: Coding assistance', 'ሳምንት 6፦ የኮዲንግ እገዛ',
      'Using AI to read, write and fix simple code as a beginner.',
      'ጀማሪ ሆነው ቀላል ኮድን ለማንበብ፣ ለመጻፍና ለማረም AIን መጠቀም።'),
  (7, 'Week 7: Automation', 'ሳምንት 7፦ አውቶሜሽን',
      'Connecting tools together to automate repetitive tasks.',
      'ተደጋጋሚ ስራዎችን አውቶሜት ለማድረግ መሳሪያዎችን ማገናኘት።'),
  (8, 'Week 8: Your AI workflow', 'ሳምንት 8፦ የእርስዎ የAI የስራ ሂደት',
      'Designing and presenting a personal or business AI workflow.',
      'የግል ወይም የንግድ AI የስራ ሂደትን መንደፍና ማቅረብ።')
) as m(position, title_en, title_am, summary_en, summary_am)
where c.slug = 'ai-mastery';

-- ---------------------------------------------------------------------------------------------------------------
-- VIP Web Development
-- ---------------------------------------------------------------------------------------------------------------
insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'en', 'VIP Web Development',
  $t$Go from beginner to building and launching your own web application.$t$,
  $t$A hybrid, project-based course for beginners. Learn to build websites and web applications step by step, and finish with a substantial original project of your own.$t$,
  $t$This course is for beginners who want to build real things on the web. You learn the foundations of HTML, CSS and JavaScript, then move on to interactive pages, web applications, data and deployment.

Learning is project-based: every stage ends with something you have built yourself. The course runs in a hybrid format, combining in-person and online sessions on Tuesdays, Thursdays and Saturdays.

It ends with a substantial original project that you design, build and launch.$t$,
  $t$Beginners who want to build websites and web applications. No previous coding experience is required.$t$,
  $t$A substantial original web project, designed and built by you, and the skills to keep building on your own.$t$,
  $j$["Structure web pages with semantic HTML", "Design responsive layouts with modern CSS that work on phones and desktops", "Add interactivity with JavaScript", "Build multi-page websites and simple web applications", "Work with forms, data and basic back-end concepts", "Use Git and GitHub to manage your code", "Deploy your projects so anyone can visit them", "Plan, build and present an original final project"]$j$::jsonb,
  $j$["No previous coding experience required", "A laptop or desktop computer", "Basic computer skills"]$j$::jsonb
from academy.courses where slug = 'vip-web-development';

insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'am', 'VIP የዌብ ዴቨሎፕመንት',
  $t$ከጀማሪነት ተነስተው የራስዎን የዌብ መተግበሪያ ይገንቡና ያስጀምሩ።$t$,
  $t$ለጀማሪዎች የተዘጋጀ ሀይብሪድ፣ በፕሮጀክት ላይ የተመሰረተ ኮርስ። ዌብሳይቶችንና የዌብ መተግበሪያዎችን ደረጃ በደረጃ መገንባት ይማሩ፤ በመጨረሻም የራስዎ የሆነ ትልቅ ኦሪጅናል ፕሮጀክት ይሰራሉ።$t$,
  $t$ይህ ኮርስ በዌብ ላይ እውነተኛ ነገሮችን መገንባት ለሚፈልጉ ጀማሪዎች ነው። የHTML፣ CSS እና JavaScript መሰረቶችን ይማራሉ፤ ከዚያም ወደ ተግባቢ ገጾች፣ የዌብ መተግበሪያዎች፣ ዳታና ዲፕሎይመንት ይሸጋገራሉ።

ትምህርቱ በፕሮጀክት ላይ የተመሰረተ ነው፤ እያንዳንዱ ደረጃ እርስዎ በገነቡት ነገር ይጠናቀቃል። ኮርሱ ማክሰኞ፣ ሐሙስና ቅዳሜ በአካልና በኦንላይን ክፍለ ጊዜዎች በሀይብሪድ መልክ ይሰጣል።

ኮርሱ እርስዎ በሚነድፉት፣ በሚገነቡትና በሚያስጀምሩት ትልቅ ኦሪጅናል ፕሮጀክት ይጠናቀቃል።$t$,
  $t$ዌብሳይቶችንና የዌብ መተግበሪያዎችን መገንባት የሚፈልጉ ጀማሪዎች። ቀደም ያለ የኮዲንግ ልምድ አያስፈልግም።$t$,
  $t$በእርስዎ የተነደፈና የተገነባ ትልቅ ኦሪጅናል የዌብ ፕሮጀክት፣ እንዲሁም በራስዎ መገንባትዎን ለመቀጠል የሚያስችል ክህሎት።$t$,
  $j$["በሴማንቲክ HTML የዌብ ገጾችን ማዋቀር", "በስልክና በዴስክቶፕ የሚሰሩ ሪስፖንሲቭ ሌይአውቶችን በዘመናዊ CSS መንደፍ", "በJavaScript ተግባቢነትን መጨመር", "ባለብዙ ገጽ ዌብሳይቶችንና ቀላል የዌብ መተግበሪያዎችን መገንባት", "ከፎርሞች፣ ከዳታና ከመሰረታዊ የባክኤንድ ጽንሰ ሀሳቦች ጋር መስራት", "ኮድዎን ለማስተዳደር Git እና GitHubን መጠቀም", "ማንም ሰው እንዲጎበኛቸው ፕሮጀክቶችዎን ዲፕሎይ ማድረግ", "ኦሪጅናል የመጨረሻ ፕሮጀክት ማቀድ፣ መገንባትና ማቅረብ"]$j$::jsonb,
  $j$["ቀደም ያለ የኮዲንግ ልምድ አያስፈልግም", "ላፕቶፕ ወይም ዴስክቶፕ ኮምፒውተር", "መሰረታዊ የኮምፒውተር ክህሎት"]$j$::jsonb
from academy.courses where slug = 'vip-web-development';

insert into academy.course_modules (course_id, position, title_en, title_am, summary_en, summary_am)
select c.id, m.position, m.title_en, m.title_am, m.summary_en, m.summary_am
from academy.courses c, (values
  (1, 'Web foundations', 'የዌብ መሰረቶች',
      'How the web works, HTML structure and your first pages.',
      'ዌብ እንዴት እንደሚሰራ፣ የHTML መዋቅርና የመጀመሪያ ገጾችዎ።'),
  (2, 'Styling and layout', 'ስታይልና ሌይአውት',
      'CSS, typography, colour, Flexbox, Grid and responsive design.',
      'CSS፣ ታይፖግራፊ፣ ቀለም፣ Flexbox፣ Grid እና ሪስፖንሲቭ ዲዛይን።'),
  (3, 'JavaScript essentials', 'የJavaScript መሰረታዊያን',
      'Variables, functions, events and changing the page with JavaScript.',
      'ተለዋዋጮች፣ ፋንክሽኖች፣ ኢቨንቶችና ገጹን በJavaScript መቀየር።'),
  (4, 'Interactive websites', 'ተግባቢ ዌብሳይቶች',
      'Forms, validation, data and building interactive features.',
      'ፎርሞች፣ ማረጋገጫ፣ ዳታና ተግባቢ ባህሪያትን መገንባት።'),
  (5, 'Web applications', 'የዌብ መተግበሪያዎች',
      'Structuring an application, working with APIs and storing data.',
      'መተግበሪያን ማዋቀር፣ ከAPIዎች ጋር መስራትና ዳታ ማስቀመጥ።'),
  (6, 'Tools and deployment', 'መሳሪያዎችና ዲፕሎይመንት',
      'Git, GitHub, hosting and launching your work online.',
      'Git፣ GitHub፣ ሆስቲንግና ስራዎን ኦንላይን ማስጀመር።'),
  (7, 'Final project', 'የመጨረሻ ፕሮጀክት',
      'Designing, building and launching a substantial original project.',
      'ትልቅ ኦሪጅናል ፕሮጀክት መንደፍ፣ መገንባትና ማስጀመር።')
) as m(position, title_en, title_am, summary_en, summary_am)
where c.slug = 'vip-web-development';

-- ---------------------------------------------------------------------------------------------------------------
-- General FAQs (describe how the platform actually works)
-- ---------------------------------------------------------------------------------------------------------------
insert into academy.faqs (course_id, position, question_en, answer_en, question_am, answer_am) values
  (null, 1, 'Who are the courses for?',
   'Our current programs are designed for beginners. Each course page lists who it is for and any prerequisites.',
   'ኮርሶቹ ለማን ናቸው?',
   'አሁን ያሉን ፕሮግራሞች ለጀማሪዎች የተዘጋጁ ናቸው። እያንዳንዱ የኮርስ ገጽ ኮርሱ ለማን እንደሆነና ቅድመ ሁኔታዎቹን ይዘረዝራል።'),
  (null, 2, 'How do I enroll?',
   'Open the course you want, choose an open intake and select Apply. You will be asked to create an account or sign in, then submit a short application. You can follow its status from your dashboard.',
   'እንዴት መመዝገብ እችላለሁ?',
   'የሚፈልጉትን ኮርስ ይክፈቱ፣ ክፍት የሆነ ዙር ይምረጡና "ያመልክቱ" የሚለውን ይጫኑ። አካውንት እንዲፈጥሩ ወይም እንዲገቡ ይጠየቃሉ፤ ከዚያም አጭር ማመልከቻ ያስገባሉ። ሁኔታውን ከዳሽቦርድዎ መከታተል ይችላሉ።'),
  (null, 3, 'Does submitting an application guarantee a place?',
   'No. Every application is reviewed by our team, and places in each intake are limited. We may approve your application, ask you for more information, or let you know if we cannot offer a place.',
   'ማመልከቻ ማስገባት ቦታ ያረጋግጣል?',
   'አያረጋግጥም። እያንዳንዱ ማመልከቻ በቡድናችን ይገመገማል፤ የእያንዳንዱ ዙር ቦታዎች ውስን ናቸው። ማመልከቻዎን ልናጸድቅ፣ ተጨማሪ መረጃ ልንጠይቅ ወይም ቦታ መስጠት ካልቻልን ልናሳውቅዎ እንችላለን።'),
  (null, 4, 'How much do the courses cost?',
   'Prices are shown on each course page in Ethiopian birr. Courses are priced per month, and some longer courses also offer a lower price when you pay for the full course up front.',
   'ኮርሶቹ ስንት ያስከፍላሉ?',
   'ዋጋዎች በእያንዳንዱ የኮርስ ገጽ ላይ በኢትዮጵያ ብር ተገልጸዋል። ኮርሶች በወር ይከፈላሉ፤ አንዳንድ ረዘም ያሉ ኮርሶች ሙሉውን ኮርስ አስቀድመው ሲከፍሉ ቅናሽ ዋጋ ያቀርባሉ።'),
  (null, 5, 'How do I pay?',
   'Once your application is approved, our team contacts you with payment instructions. Your place is confirmed after payment.',
   'እንዴት እከፍላለሁ?',
   'ማመልከቻዎ ከጸደቀ በኋላ ቡድናችን የክፍያ መመሪያዎችን ይዞ ያገኝዎታል። ቦታዎ የሚረጋገጠው ከክፍያ በኋላ ነው።'),
  (null, 6, 'Which languages are the courses taught in?',
   'Each course page shows its teaching languages. Our current programs are offered in English and Amharic.',
   'ኮርሶቹ በየትኛው ቋንቋ ይሰጣሉ?',
   'እያንዳንዱ የኮርስ ገጽ የማስተማሪያ ቋንቋዎቹን ያሳያል። አሁን ያሉን ፕሮግራሞች በእንግሊዝኛና በአማርኛ ይሰጣሉ።'),
  (null, 7, 'What is the difference between online, in-person and hybrid courses?',
   'Online courses are taught live over the internet. In-person courses meet at a physical location. Hybrid courses combine both. The format of each course and intake is shown on its page.',
   'በኦንላይን፣ በአካልና በሀይብሪድ ኮርሶች መካከል ያለው ልዩነት ምንድነው?',
   'የኦንላይን ኮርሶች በኢንተርኔት በቀጥታ ይሰጣሉ። በአካል የሚሰጡ ኮርሶች በአንድ ቦታ ይካሄዳሉ። ሀይብሪድ ኮርሶች ሁለቱንም ያጣምራሉ። የእያንዳንዱ ኮርስና ዙር አይነት በገጹ ላይ ይታያል።'),
  (null, 8, 'How can I contact you?',
   'Use the contact page or email eaglelabs7575@gmail.com. We reply as soon as we can.',
   'እንዴት ላገኛችሁ እችላለሁ?',
   'የመገናኛ ገጹን ይጠቀሙ ወይም በ eaglelabs7575@gmail.com ኢሜይል ይላኩ። በተቻለ ፍጥነት እንመልሳለን።');

-- ---------------------------------------------------------------------------------------------------------------
-- Legal pages. They describe what this platform actually does; they make no claims of compliance with any specific law.
-- Have them reviewed by a qualified lawyer before launch; edit them in Admin > Pages.
-- ---------------------------------------------------------------------------------------------------------------
insert into academy.pages (slug, locale, title, body) values
('privacy', 'en', 'Privacy Policy', $p$## Who we are
Eagle Labs Academy is the education division of Eagle Labs. In this policy, "we" and "us" mean Eagle Labs Academy. You can contact us at eaglelabs7575@gmail.com.

## Information we collect
Account information: your full name, your email address, your password and, if you choose to give it, your phone number. Your password is stored only as a secure one-way hash; we cannot read it.

Profile information you choose to add, such as your city, country, education level and occupation.

Enrollment applications: the course and intake you apply for, your answers on the application form, the price option you select and the status of your application.

Messages you send us through the contact form.

Security information: records of your sign-in sessions and limited request records used to prevent abuse. Network addresses used for abuse prevention are stored only in a hashed form.

## How we use your information
To create and protect your account. To review your applications and contact you about them. To reply to your messages. To organise and run the courses you join. To keep the service secure and prevent misuse.

We do not sell your personal information.

## Cookies
We use only the cookies the website needs to work: a session cookie that keeps you signed in, a security cookie that protects forms against cross-site request forgery, and a cookie that remembers your language. We do not use advertising or tracking cookies.

## Who can see your information
Authorised Eagle Labs Academy administrators. Instructors can see the names and email addresses of students who are approved for the intakes they teach.

We use service providers to run the platform: website hosting, a database provider and an email delivery service. They process information only to provide those services to us.

## How long we keep information
We keep your account information while your account exists. Expired sign-in sessions and expired one-time links are deleted automatically. You can ask us to correct or delete your information at any time.

## Your choices
You can update your profile from your account at any time. To ask for a copy of your information, a correction or deletion, contact us at eaglelabs7575@gmail.com.

## Changes to this policy
When our practices change we will update this page.$p$),
('terms', 'en', 'Terms and Conditions', $p$## About these terms
These terms apply when you use the Eagle Labs Academy website and its services. By creating an account or applying for a course, you agree to them.

## Your account
Give accurate information and keep it up to date. Keep your password private; you are responsible for activity on your account. One account per person. We may suspend accounts that misuse the service or break these terms.

## Applications and enrollment
Submitting an application does not guarantee a place. Places in each intake are limited. We review every application and may approve it, decline it or ask you for more information. After approval we contact you with payment instructions. Your place is confirmed, and course access begins, only once your enrollment is confirmed.

## Fees
Fees are shown on each course page in Ethiopian birr (ETB). Where offered, you can pay monthly or pay for the full course up front. If you have questions about fees or refunds, contact us before you pay.

## Changes to courses
Schedules, locations, instructors and course content may change. We will inform enrolled students of changes that affect them.

## Acceptable use
Do not share your account, try to access other people's information, interfere with the service, or behave disrespectfully towards instructors or other students.

## Course materials
Course materials are provided for your personal learning. Do not copy, sell or redistribute them without our permission.

## Availability
We work to keep the website available and accurate, but we cannot guarantee that it will always be uninterrupted or error-free.

## Changes to these terms
We may update these terms. When we do, we will update this page.

## Contact
eaglelabs7575@gmail.com$p$);

insert into academy.schema_migrations (version, name) values ('0003', 'initial_catalog');
