// services/quizService.js
const Quiz = require('../models/Quiz');
const QuizResult = require('../models/QuizResult');
const supabase = require('../config/supabase');

class QuizAccessError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const todayString = () => new Date().toISOString().split('T')[0];

// Retire la bonne réponse des questions avant de les envoyer à un étudiant
const stripAnswers = (quiz) => ({
  ...quiz,
  questions: (quiz.questions || []).map(({ correct_answer, ...q }) => q),
});

class QuizService {
  static async getQuizzesForStudent(studentLevel, studentId) {
    const quizzes = await Quiz.findAll(studentLevel);
    const results = await QuizResult.getStudentResults(studentId);
    const resultsMap = new Map(results?.map(r => [r.quiz_id, r]));
    
    const today = new Date().toISOString().split('T')[0];
    
    return quizzes.map(quiz => {
      const isCompleted = resultsMap.has(quiz.id);
      const isActivePeriod = quiz.start_date <= today && quiz.end_date >= today;
      
      return {
        ...quiz,
        completed: isCompleted,
        is_active_period: isActivePeriod,
        can_take: !isCompleted && isActivePeriod,
        result: resultsMap.get(quiz.id) || null
      };
    }).filter(quiz => quiz.completed || quiz.is_active_period);
  }

  static async getQuizById(quizId) {
    return await Quiz.findWithQuestions(quizId);
  }

  // Vérifie qu'un étudiant a le droit d'ouvrir / soumettre ce quiz :
  // quiz actif, de SON niveau (lu en base, pas dans le JWT qui peut dater
  // d'avant une promotion) et dans sa période d'ouverture.
  static async assertStudentAccess(quiz, studentId) {
    if (!quiz || quiz.is_active === false) throw new QuizAccessError(404, 'Quiz introuvable');

    const { data: student, error } = await supabase
      .from('students')
      .select('level')
      .eq('id', studentId)
      .is('deleted_at', null)
      .maybeSingle();
    if (error) throw error;
    if (!student) throw new QuizAccessError(403, 'Accès refusé');

    if (quiz.level != null && Number(quiz.level) !== Number(student.level)) {
      throw new QuizAccessError(403, "Ce quiz n'est pas pour votre niveau");
    }
    const today = todayString();
    if ((quiz.start_date && quiz.start_date > today) || (quiz.end_date && quiz.end_date < today)) {
      throw new QuizAccessError(403, "Ce quiz n'est pas ouvert actuellement");
    }
  }

  // Version étudiant : contrôle d'accès + questions SANS les bonnes réponses
  static async getQuizForStudent(quizId, studentId) {
    const quiz = await Quiz.findWithQuestions(quizId);
    await this.assertStudentAccess(quiz, studentId);
    return stripAnswers(quiz);
  }

  static async submitQuiz(studentId, quizId, answers) {
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      throw new QuizAccessError(400, 'Réponses invalides');
    }

    const quiz = await Quiz.findWithQuestions(quizId);
    await this.assertStudentAccess(quiz, studentId);

    // Une seule soumission par quiz (comme l'interface : "can_take = non complété").
    // Avant, on pouvait resoumettre à volonté et écraser son résultat.
    const existing = await QuizResult.findByStudentAndQuiz(studentId, quizId);
    if (existing) throw new QuizAccessError(409, 'Vous avez déjà répondu à ce quiz');

    if (!quiz.questions || quiz.questions.length === 0) {
      throw new QuizAccessError(400, 'Ce quiz ne contient aucune question');
    }
    
    // Calculer le score
    let score = 0;
    const answerRecords = [];
    
    for (const question of quiz.questions) {
      const selectedAnswer = answers[question.id];
      const isCorrect = selectedAnswer === question.correct_answer;
      if (isCorrect) score++;
      
      answerRecords.push({
        student_id: studentId,
        quiz_id: quizId,
        question_id: question.id,
        selected_answer: selectedAnswer || null,
        is_correct: isCorrect
      });
    }
    
    // Supprimer les anciennes réponses
    await QuizResult.deleteOldAnswers(studentId, quizId);
    
    // Sauvegarder les réponses
    await QuizResult.saveAnswers(answerRecords);
    
    // Sauvegarder le résultat
    const totalQuestions = quiz.questions.length;
    const percentage = (score / totalQuestions) * 100;
    
    const result = await QuizResult.saveResult({
      student_id: studentId,
      quiz_id: quizId,
      score,
      total_questions: totalQuestions,
      percentage,
      submitted_at: new Date().toISOString()
    });
    
    // ✅ AJOUTÉ - Vérifier si score parfait pour badge (optionnel)
    if (percentage === 100) {
      // Ici vous pouvez déclencher une vérification de badge
    }
    
    return { score, totalQuestions, percentage, resultId: result.id };
  }
}

module.exports = QuizService;
module.exports.QuizAccessError = QuizAccessError;