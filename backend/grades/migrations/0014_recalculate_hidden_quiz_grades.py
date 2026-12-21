from django.db import migrations


def recalculate_hidden_quiz_grades(apps, schema_editor):
    from grades.models import GradeItem
    from grades.services import HIDDEN_LESSON_QUIZZES, recompute_linked_quiz_grades

    recompute_linked_quiz_grades(GradeItem.objects.filter(HIDDEN_LESSON_QUIZZES))


class Migration(migrations.Migration):
    atomic = False

    dependencies = [
        ('grades', '0013_gradebook_release_pilot_and_history'),
        ('learning_modules', '0038_global_quiz_submission_access'),
    ]

    operations = [
        migrations.RunPython(recalculate_hidden_quiz_grades, migrations.RunPython.noop),
    ]
