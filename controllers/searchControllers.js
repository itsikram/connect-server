const { prisma, populated, containsInsensitive } = require("../utils/db");
const {
  profileArgs,
  postInclude,
  watchInclude,
  shapePost,
  shapeWatch,
  visibleWhere,
  hideClosedParents,
} = require("../services/contentShape");
const {
  getSearchMatchScore,
  getSearchTokens,
} = require("../utils/searchMatching");

// People type a few words. Each word is looked up in the database and then
// compared letter by letter with a hundred captions, so what is searched, and
// how much of a caption, has an end.
const MAX_INPUT = 100;
const MAX_TOKENS = 10;
const MAX_CAPTION = 1000;
// All captions of one search together. Usual ones have far fewer letters; when
// they do not, only the beginning of the last ones is compared.
const MAX_COMPARED = 30000;
const MIN_CAPTION = 200;

exports.getSearchResult = async (req, res, next) => {
  try {
    const queryString = String(req.query.input || "").trim().slice(0, MAX_INPUT).trim();

    let searchResponse = {
      posts: null,
      users: null,
      videos: null,
    };

    const nameFields = ["fullName", "banglaName", "displayName", "nickname", "username"];
    // Not the people who blocked this person. The ones this person blocked stay:
    // unblocking is done on their profile.
    const blockedBy = req.profile?.blockedBy || [];
    let usersFound = await prisma.profile.findMany({
      where: {
        OR: nameFields.map((field) => ({ [field]: containsInsensitive(queryString) })),
        ...(blockedBy.length ? { id: { notIn: blockedBy } } : {}),
      },
      select: {
        id: true,
        fullName: true,
        displayName: true,
        username: true,
        nickname: true,
        banglaName: true,
        profilePic: true,
        bio: true,
        user: true,
        userDoc: { select: { id: true, firstName: true, surname: true, username: true } },
      },
      take: 25,
    });
    usersFound = populated(usersFound, "user");

    if (usersFound) {
      searchResponse.users = usersFound;
    }

    // The author as in the feed: display fields only
    const authorArgs = profileArgs();
    const visible = await visibleWhere(req.profile);
    const postRows = await prisma.post.findMany({
      where: { AND: [{ caption: containsInsensitive(queryString) }, visible] },
      include: postInclude({ author: authorArgs }),
      take: 25,
    });
    let postsFound = await hideClosedParents(postRows.map(shapePost), visible);

    if (postsFound) {
      searchResponse.posts = postsFound;
    }
    const allTokens = getSearchTokens(queryString);
    const videoTokens = allTokens.slice(0, MAX_TOKENS);
    const compared = allTokens.length > MAX_TOKENS ? videoTokens.join(" ") : queryString;
    const findVideos = ({ where, ...args }) =>
      prisma.watch
        .findMany({
          ...args,
          where: where ? { AND: [where, visible] } : visible,
          include: watchInclude({ author: authorArgs }),
          take: 100,
        })
        .then((rows) => rows.map(shapeWatch));
    let videoCandidates = videoTokens.length
      ? await findVideos({
          where: { OR: videoTokens.map((token) => ({ caption: containsInsensitive(token) })) },
        })
      : [];

    // If every token was misspelled, compare against a bounded recent set
    // rather than returning no result immediately.
    if (videoCandidates.length === 0 && videoTokens.length > 0) {
      videoCandidates = await findVideos({ orderBy: { createdAt: "desc" } });
    }

    let left = MAX_COMPARED;
    const videosFound = videoCandidates
      .map((video) => {
        const caption = String(video.caption || "").slice(0, Math.max(MIN_CAPTION, Math.min(MAX_CAPTION, left)));
        left -= caption.length;
        return { video, score: getSearchMatchScore(compared, caption) };
      })
      .filter(({ score }) => score >= 0.55)
      .sort((left, right) => right.score - left.score)
      .slice(0, 20)
      .map(({ video }) => video);

    searchResponse.videos = videosFound;

    if (usersFound || postsFound || videosFound) {
      return res.status(200).json(searchResponse);
    }

    return res.status(400).json({ message: "No search results found" });
  } catch (e) {
    next(e);
  }
};
